# Docker Hub Cloudflare Worker 加速代理

用 Cloudflare Worker 反代 Docker Hub（`registry-1.docker.io` + `auth.docker.io`），
解决国内环境下 `docker pull` 无法访问 Docker Hub 的问题。

## 原理

- Docker 客户端拉镜像时会访问两类地址：
  - `auth.docker.io` —— 获取认证 token
  - `registry-1.docker.io` —— 获取 manifest 和 blob（镜像层数据）
- 这个 Worker 部署在你自己的域名下（Cloudflare 托管），根据请求路径判断
  该转发到哪个官方主机，并且改写返回的认证信息，让整个拉取流程完全走你的域名，
  不会中途绕回官方地址。

## 为什么不能直接用 CNAME（橙云）代替 Worker

- 需要按路径（`/token` vs 其他）分流到两个不同的官方域名，纯 DNS/CNAME 做不到应用层路由
- 需要改写 `Www-Authenticate` 响应头，否则客户端认证会绕过你的域名直连官方
- blob 下载的重定向目标需要被吃掉（见下条），CNAME 无法处理

## 为什么 blob 请求要用 `redirect: 'follow'`，而不是转发 307 给客户端

Docker Hub 的 blob（镜像层）实际存储在 `production.cloudflare.docker.com`。
这个域名在国内长期处于 **DNS 污染 + SNI 阻断** 状态，客户端如果拿到跳转地址
自己去连，会直接失败。所以本方案让 Worker 自己吃下这个重定向、把内容代理
转发回客户端，代价是会消耗 Workers 的出口流量额度。

## 为什么必须绑自定义域名（国内被墙）

Worker 部署后默认会分配一个 `<name>.<你的子域>.workers.dev` 的免费域名，但**这个
`*.workers.dev` 域名在国内被墙**（DNS 污染 + SNI 阻断），无法作为镜像源使用。
因此本方案在 `wrangler.toml` 里 `workers_dev = false` 关掉它，改为**必须绑定一个
自己的自定义域名**（如 `docker.yourdomain.com`）：

- 自定义域名走 Cloudflare 正常的 CDN 边缘 IP，被墙概率远低于 `workers.dev`；
  即便某个域名被针对，也可随时换二级域名，成本很低。
- 用自己的域名也便于后续加访问控制，避免 Worker 额度被陌生人白嫖。

绑定方式已在 `wrangler.toml` 的 `routes` + `custom_domain = true` 中配置，
`npx wrangler deploy` 时自动创建 DNS 记录并签发证书，无需手动操作 Dashboard。

> 注意：`custom_domain` 要求该域名的 DNS 托管在 Cloudflare。它与「橙云/灰云」
> 无关——自定义域名类型的 Worker 路由不依赖 DNS 代理开关。

## 缓存（含私有镜像的鉴权保护）

blob 内容是按 `sha256:xxxx` digest 寻址的，内容不可变，因此对 blob 请求启用了
Cloudflare Cache API，命中缓存的层不会重复回源，可以减少流量消耗和加速二次拉取。
manifest 不缓存（可能会变化）。

**为什么缓存不会导致私有镜像泄露：** 公有和私有镜像的 blob 请求都带 `Bearer` token，
无法在这一层区分。如果直接返回缓存，别人只要知道私有镜像的 blob URL，就能不带凭据
命中缓存、越权拿到私有层数据。为此，Worker 在**缓存命中时不会无脑返回**，而是先用
调用方自己的 `Authorization` 向官方 registry 发一个轻量 `HEAD` 鉴权：

- 有权限 → 返回缓存正文（省掉 blob 大文件的回源流量）；
- 无权限 → 官方返回 401/403，丢弃这次命中并正常回源，客户端最终拿到 401/403。

`HEAD` 只校验权限、不下载正文，开销相比 blob 正文可忽略，因此公有镜像照常享受缓存加速，
私有镜像也不会被越权命中。

## 部署步骤（`npx wrangler deploy`）

推荐用 [Wrangler](https://developers.cloudflare.com/workers/wrangler/) 命令行部署，配置即代码，
比 Dashboard 手动粘贴更可复现。配置文件为 [`wrangler.toml`](wrangler.toml)（与本文件同在 `src/` 下）。

> 下面命令均在**项目根目录**执行，并用 `-c src/wrangler.toml` 指定配置路径；
> 也可以先 `cd src` 再执行，届时可省略 `-c` 参数。

### 前置条件

- 一个域名，且其 DNS 已托管在 Cloudflare（在 Cloudflare 添加站点、把 NS 指过来即可）。
  **国内必须绑定自定义域名**，原因见下方「为什么必须绑自定义域名」。
- 本机装了 Node.js（`npx` 随 npm 一起提供），无需全局安装 wrangler。

### 1. 登录 Cloudflare

```bash
npx wrangler login
```

浏览器授权后即完成登录。

### 2. 配置自定义域名

编辑 `src/wrangler.toml`，把 `docker.example.com` 换成你自己的子域名，
并取消 `routes` 那几行的注释：

```toml
routes = [
  { pattern = "docker.yourdomain.com", custom_domain = true }
]
```

`custom_domain = true` 会让 wrangler 在部署时**自动创建 DNS 记录并签发证书**，
无需再去 Dashboard 手动加 Route 或 CNAME。该子域名此前不能已存在冲突的 DNS 记录。

### 3. 部署

```bash
npx wrangler deploy -c src/wrangler.toml
```

看到输出里的 `https://docker.yourdomain.com` 即部署成功。

### 4. 验证 Worker 本身可用

```bash
# 应返回 401 且响应头带 Www-Authenticate（说明反代与认证改写生效）
curl -I https://docker.yourdomain.com/v2/
```

想看实时请求日志排查问题：`npx wrangler tail -c src/wrangler.toml`。

### 5. 配置 Docker 客户端（加速地址）

有两种用法，二选一或都用（下文把 `docker.yourdomain.com` 换成你自己的域名）。

#### 方式 A：配成镜像加速器（推荐，拉公有官方镜像最省事）

编辑 `/etc/docker/daemon.json`（没有就新建）：

```json
{
  "registry-mirrors": ["https://docker.yourdomain.com"]
}
```

重启 Docker 生效：

```bash
sudo systemctl daemon-reload
sudo systemctl restart docker
```

之后照常拉镜像即可，Docker 会自动走加速地址，命令不用改：

```bash
docker pull nginx:latest          # 实际通过你的代理拉取
docker pull redis:7
```

> 说明：`registry-mirrors` 只对 **Docker Hub 官方仓库**生效（`docker.io`），
> 且默认只加速匿名可拉的公有镜像；对私有镜像请用下面的方式 B。

#### 方式 B：把域名当作 registry 前缀直接拉（公有 / 私有都可用）

不改 `daemon.json`，在镜像名前面加上你的域名：

```bash
# 公有官方镜像（library 命名空间要补全）
docker pull docker.yourdomain.com/library/nginx:latest

# 公有第三方镜像
docker pull docker.yourdomain.com/bitnami/redis:latest
```

### 6. 登录拉取私有镜像

私有镜像必须先登录。对你的代理域名执行 `docker login`，用你的 **Docker Hub 账号**
（用户名 + [Access Token](https://app.docker.com/settings/personal-access-tokens)，
比用密码更安全）：

```bash
docker login docker.yourdomain.com
# Username: <你的 Docker Hub 用户名>
# Password: <你的 Docker Hub Access Token 或密码>
```

登录后即可拉取自己的私有镜像（把 `yourname/private-app` 换成你的私有仓库）：

```bash
docker pull docker.yourdomain.com/yourname/private-app:latest
```

原理：`docker login` 的账号密码会被 Worker 转发给官方 `auth.docker.io` 校验，
拿到带权限的 token 后再拉取；缓存层也会用这个 token 做鉴权（见上文「缓存」一节），
不会把私有层泄露给无权限的人。

> 登出：`docker logout docker.yourdomain.com`。
>
> 若同时配了方式 A 的 `registry-mirrors`，注意 mirror 通道一般只走匿名公有拉取；
> 拉私有镜像请用方式 B 的「域名/仓库名」完整写法，确保带上登录凭据。

## 已知限制

- **免费版 Workers 有请求次数/流量限额**，个人使用没问题，团队/生产环境大量拉取
  建议升级付费版，或自建 registry mirror（见下方"可选优化"）。
- 仅代理 Docker Hub 官方仓库（`registry-1.docker.io`），不支持第三方 registry
  （如 `ghcr.io`、`gcr.io`），如需支持需要额外增加路由分支。
- 缓存基于 Cloudflare Cache API，缓存节点是边缘级别的，不同区域的边缘节点
  缓存不互通，命中率受访问分布影响。

## 可选优化方向

- 如果流量较大，可以考虑自建服务器 + 官方 `registry` 镜像做本地缓存
  （持久化存储，命中率比边缘 Cache API 更稳定），Worker 只作为兜底代理
- 增加简单的访问控制（如自定义 header 校验），避免被陌生人白嫖你的 Worker 额度