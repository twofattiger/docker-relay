/**
 * Cloudflare Worker: Docker Hub 镜像加速代理
 *
 * 功能：
 * 1. 代理 registry-1.docker.io（镜像拉取）和 auth.docker.io（认证 token）
 * 2. 改写 Www-Authenticate 响应头，让客户端认证请求也走你自己的域名
 * 3. blob 大文件全程由 Worker 代理转发（国内环境下不能用 307 甩给客户端，
 *    因为官方 blob 存储域名 production.cloudflare.docker.com 在国内被
 *    DNS 污染 + SNI 阻断，客户端直连会失败）
 * 4. 对 blob 请求启用 Cache API 缓存（blob 内容按 digest 寻址，不可变，
 *    适合长期缓存，减少重复回源）；缓存命中时会先用调用方的凭据向官方
 *    做一次 HEAD 鉴权，确认有权限后才返回缓存，避免私有镜像被越权命中
 * 5. 屏蔽根路径访问，避免被扫描器/爬虫探测到这是一个 registry 代理
 */

const HUB_HOST = 'registry-1.docker.io';
const AUTH_HOST = 'auth.docker.io';

// blob 内容不可变，可以放心长期缓存
const BLOB_CACHE_TTL = 60 * 60 * 24 * 7; // 7 天

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 处理跨域预检
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
          'Access-Control-Allow-Headers': '*',
        },
      });
    }

    // 【安全拦截】屏蔽根路径直接访问，防止被扫描器/爬虫探测
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response('Access Denied', { status: 403 });
    }

    // 判断是镜像流量还是认证流量
    const isAuthRequest =
      url.pathname === '/token' || url.pathname.startsWith('/v2/token');
    const targetHost = isAuthRequest ? AUTH_HOST : HUB_HOST;

    // blob 请求判断（用于决定是否走缓存）
    const isBlobRequest = url.pathname.includes('/blobs/');
    const isReadMethod = request.method === 'GET' || request.method === 'HEAD';

    // 构造转发请求头（提前构造，下面缓存鉴权探测也要复用）
    url.hostname = targetHost;
    const newHeaders = new Headers(request.headers);
    newHeaders.delete('host'); // 交给 fetch 自动根据 URL 设置，手动 set 不会生效

    const cache = caches.default;

    // 【缓存命中处理】仅 GET/HEAD 且是 blob 请求才查缓存
    if (isBlobRequest && isReadMethod) {
      const cached = await cache.match(request);
      if (cached) {
        // 【安全】不能无脑返回缓存！公有和私有镜像的 blob 请求都带 Bearer token，
        // 长得一样。若直接返回缓存，私有镜像的层会被无权限者越权命中。
        // 因此这里用调用方自己的 Authorization 向官方 registry 做一次轻量 HEAD 鉴权：
        //  - 有权：registry 返回 200/307（307 是重定向到存储域名），此时返回缓存正文，
        //    省掉 blob 大文件的回源下载流量；
        //  - 无权：registry 返回 401/403，说明是越权访问，丢弃这次误命中，
        //    继续走下面的正常回源，客户端最终会拿到官方的 401/403。
        // HEAD 只校验权限、不下载正文，相比缓存的 blob 正文流量可忽略。
        const authProbe = await fetch(new Request(url, {
          method: 'HEAD',
          headers: newHeaders,
          redirect: 'manual', // 只要 registry 的鉴权结论，不跟随到存储域名
        }));
        if (authProbe.status !== 401 && authProbe.status !== 403) {
          return cached;
        }
        // 无权则不返回缓存，继续往下正常回源
      }
    }

    const upstreamRequest = new Request(url, {
      method: request.method,
      headers: newHeaders,
      body: request.body,
      redirect: 'follow', // 关键：必须 follow，让 Worker 代理吃掉 302/307，
                           // 不能把重定向暴露给国内客户端（目标域名会被墙）
    });

    let response;
    try {
      response = await fetch(upstreamRequest);
    } catch (err) {
      return new Response(`Upstream fetch failed: ${err.message}`, { status: 502 });
    }

    // 拦截响应头
    const responseHeaders = new Headers(response.headers);

    // 强行改写官方返回的认证域名为你的自建域名，
    // 否则 docker login / docker pull 认证时会绕过你的代理直连官方
    const wwwAuth = responseHeaders.get('Www-Authenticate');
    if (wwwAuth && wwwAuth.includes(AUTH_HOST)) {
      responseHeaders.set(
        'Www-Authenticate',
        wwwAuth.replace(AUTH_HOST, request.headers.get('host'))
      );
    }

    // 允许跨域
    responseHeaders.set('Access-Control-Allow-Origin', '*');

    const finalResponse = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });

    // 写入缓存：仅对成功的 blob GET 请求缓存
    if (
      isBlobRequest &&
      request.method === 'GET' &&
      response.ok
    ) {
      const cacheHeaders = new Headers(finalResponse.headers);
      cacheHeaders.set('Cache-Control', `public, max-age=${BLOB_CACHE_TTL}`);
      const cacheableResponse = new Response(finalResponse.clone().body, {
        status: finalResponse.status,
        statusText: finalResponse.statusText,
        headers: cacheHeaders,
      });
      ctx.waitUntil(cache.put(request, cacheableResponse));
    }

    return finalResponse;
  },
};