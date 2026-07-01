# docker-relay

基于 Cloudflare Worker 的 Docker Hub 镜像加速代理，解决国内 `docker pull` 无法访问 Docker Hub 的问题。

## 特性

- 反代 `registry-1.docker.io`（镜像）与 `auth.docker.io`（认证），按路径自动分流
- 改写 `Www-Authenticate` 响应头，让认证流程全程走自己的域名
- blob 大文件由 Worker 全程代理转发（不把 307 重定向甩给客户端，因为官方 blob 存储域名在国内被墙）
- 对 blob 启用 Cloudflare Cache API 缓存，二次拉取更快、更省流量；缓存命中时先校验调用方权限，私有镜像不会被越权命中
- 屏蔽根路径访问，降低被扫描器探测的风险

## 部署

```bash
npx wrangler login
# 编辑 src/wrangler.toml，填入自己的自定义域名并取消 routes 注释
npx wrangler deploy -c src/wrangler.toml
```

> 国内 `*.workers.dev` 被墙，**必须绑定自定义域名**（域名 DNS 需托管在 Cloudflare）。

## 使用方法

下文把 `docker.yourdomain.com` 换成你部署时绑定的域名。

### 拉取公有镜像

**方式 A：配成镜像加速器**（推荐，命令不用改）。编辑 `/etc/docker/daemon.json`：

```json
{
  "registry-mirrors": ["https://docker.yourdomain.com"]
}
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart docker
docker pull nginx:latest      # 自动走加速地址
```

**方式 B：域名当前缀直接拉**（不改配置）：

```bash
docker pull docker.yourdomain.com/library/nginx:latest
```

### 登录拉取私有镜像

私有镜像先登录（推荐用 Docker Hub 的 Access Token 代替密码）：

```bash
docker login docker.yourdomain.com
docker pull docker.yourdomain.com/yourname/private-app:latest
```

账号密码会被转发到官方 `auth.docker.io` 校验；缓存层也会用该凭据鉴权，不会泄露私有层。

## 文档

完整的原理说明、部署细节与已知限制见 [`src/readme.md`](src/readme.md)。

## 目录结构

```
src/
├── worker.js       # Worker 主逻辑
├── wrangler.toml   # 部署配置
└── readme.md       # 详细文档
```
