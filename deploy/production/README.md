# 杭州 ECS 单机部署

代码推送到 GitHub 后，在 ECS 拉取并使用 Docker Compose 构建。后端镜像使用根 `Dockerfile`，包含管理后台。入口镜像使用 `chat.Dockerfile`，把 `WhaleClient/web/dist/` 交给 Nginx 托管。PostgreSQL 16、Redis 和应用数据各用独立命名卷。公网只发布 Nginx 的 IPv4 `80/443`。

## 1. DNS、安全组和登录方式

1. 到 `whale-girl.com` 当前权威 DNS 服务商的解析页面添加下表记录，记录值都填 ECS 控制台显示的公网 IPv4。初期由客户端直连 ECS，暂不配置 CDN 或负载均衡。检查现有 A、AAAA 和 CNAME，清理仅属于这两个入口且已确认过时的记录。域名已用于其他站点时，先确认切换时间。[阿里云公网权威解析说明](https://help.aliyun.com/zh/dns/pubz-add-parsing-record/)

   | 类型 | 主机记录 | 入口 |
   | --- | --- | --- |
   | A | `@` | `https://whale-girl.com` 聊天端 |
   | A | `whale-admin` | `https://whale-admin.whale-girl.com` 管理端 |

2. 在 ECS 安全组入方向放行 `80/443`，将 `22` 限制为管理员公网 IP/CIDR。两个站点都需要允许证书机构从公网访问 `80`。上线前从 ECS 之外查验这两条 A 记录均返回本机公网地址。若有 AAAA，只有确实启用了 IPv6 入口才保留。已有 SSH 访问时，先确认新规则允许新的连接，再收紧旧规则。[ECS 安全组](https://help.aliyun.com/zh/ecs/user-guide/start-using-security-groups) · [Let's Encrypt HTTP-01](https://letsencrypt.org/docs/challenge-types/#http-01-challenge)

3. 默认使用自有后端邮箱认证；微信开放平台网站应用配置 `WECHAT_OPEN_APP_ID`、`WECHAT_OPEN_APP_SECRET`、`WECHAT_OPEN_REDIRECT_URI=https://whale-girl.com/wechat-callback.html` 后，开启 `ENABLE_WECHAT_LOGIN`。应用密钥仅放服务器，回调页由本站提供。

## 2. 从 GitHub 拉取并配置服务

以受信的部署账号把仓库克隆到 `/opt/whale`，确认 `docker compose version` 和 `docker buildx version` 可用。私有仓库可给 ECS 配该仓库的只读 Deploy Key。下面以仓库当前的 `master` 为例，如果实际发布分支不同，替换分支名。[GitHub Deploy Key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys#deploy-keys)

```bash
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 0750 /opt/whale
git clone --branch master https://github.com/ch4wt/whale.git /opt/whale
cd /opt/whale
sudo install -d -m 0700 /etc/whale
sudo install -d -m 0755 /var/www/whale-acme
sudo python3 - <<'PY'
from pathlib import Path
from secrets import token_hex
import os

os.umask(0o077)
secret_names = ('POSTGRES_ADMIN_PASSWORD', 'APP_DB_PASSWORD', 'REDIS_PASSWORD',
                'SESSION_SECRET', 'CRYPTO_SECRET')
template = Path('.env.prod.example').read_text()
for name in secret_names:
    template = template.replace(f'{name}=\n', f'{name}={token_hex(32)}\n', 1)
with Path('/etc/whale/production.env').open('x') as env_file:
    env_file.write(template)
PY
sudo install -m 0600 deploy/production/admin-access.conf.example /etc/whale/admin-access.conf
sudoedit /etc/whale/admin-access.conf
```

把管理白名单示例地址替换成管理者的实际公网 IP 或 CIDR，保留最后的 `deny all;`。检查 Compose 使用的 `172.29.64.0/24` 与服务器已有网络互不冲突。若需换网段，同时改 Compose 静态 IP 与 `TRUSTED_PROXIES`。检查 ECS 上工作目录 `/opt/whale` 及其中脚本只有受信部署账号可修改。密码初次生成后保留，日常更新不重复执行初始化命令。

## 3. 签发证书、构建并启动

两个 DNS 生效后，在 ECS 安装 Certbot。以下借助一个临时 HTTP 容器为两域名签发同一张证书，再使用生产 Nginx 续期。

```bash
sudo apt-get update
sudo apt-get install -y certbot
sudo docker run -d --rm --name whale-acme-bootstrap -p 0.0.0.0:80:80 \
  --mount type=bind,source=/var/www/whale-acme,target=/usr/share/nginx/html,readonly \
  nginx:1.28-alpine
sudo certbot certonly --webroot -w /var/www/whale-acme --cert-name whale-girl.com \
  -d whale-girl.com -d whale-admin.whale-girl.com
sudo docker stop whale-acme-bootstrap

cd /opt/whale
prod() { sudo docker compose --env-file /etc/whale/production.env -f deploy/production/compose.yaml "$@"; }
prod config --quiet
prod build new-api
prod build edge
prod up -d --wait postgres redis
prod up -d --wait new-api
prod run --rm --no-deps edge nginx -t
prod up -d --wait edge
prod ps
```

两次构建串行执行，减少 2 核 4 GiB ECS 同时承担的构建负荷。若 Go 或基础镜像下载在国内网络受阻，可将 `/etc/whale/production.env` 的 `NEW_API_DOCKERFILE` 切为仓库已有的 `Dockerfile.cn` 并重试后端构建。首次从管理白名单地址完成管理员初始化。聊天域名屏蔽 `/api/setup`。Nginx 静态托管聊天端，将用户端需要的 API、头像、SSE 和 WebSocket 原样转给后端。[Docker Compose Build](https://docs.docker.com/reference/compose-file/build/)

为 Certbot 安装续期后重载钩子，再执行续期演练。

```bash
sudo install -d /etc/letsencrypt/renewal-hooks/deploy
sudo tee /etc/letsencrypt/renewal-hooks/deploy/whale-nginx >/dev/null <<'SH'
#!/bin/sh
set -eu
cd /opt/whale
docker compose --env-file /etc/whale/production.env -f deploy/production/compose.yaml exec -T edge nginx -s reload
SH
sudo chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/whale-nginx
sudo certbot renew --dry-run
```

日常发布在 ECS 执行 `git pull --ff-only`、`prod build new-api`、`prod build edge`、`prod up -d --wait`。保留上一版 Git 提交号和可回切镜像。遇到数据库迁移时，先演练恢复并校验回退版本的 Schema 兼容性。构建耗时或多台部署成为问题时再引入 GitHub Actions 和镜像仓库。阿里云目前把免费限额的 ACR 个人版限定为开发测试用途。 [ACR 版本差异](https://help.aliyun.com/zh/acr/product-overview/differences-between-personal-edition-instances-and-enterprise-edition-instances)

## 4. 创建杭州 OSS 与备份任务

1. 在阿里云 OSS 控制台进入「Bucket 列表 → 创建 Bucket」。输入一个全局唯一的名字，地域选「华东 1（杭州）」，存储类型选「标准存储」，访问权限选「私有」，保持阻止公共访问。Bucket 创建后，记下名称和内网 Endpoint `https://oss-cn-hangzhou-internal.aliyuncs.com`。在生命周期规则里只匹配 `postgres-backups/`，将对象过期时间设为 30 天，并设置过期未完成分片清理。[创建 OSS Bucket](https://help.aliyun.com/zh/oss/user-guide/create-a-bucket-4) · [OSS 生命周期规则](https://help.aliyun.com/zh/oss/user-guide/lifecycle-rules-based-on-the-last-modified-time/)

2. 同一 ECS 按 Docker 默认 iptables 后端部署时，先安装并启动下面的容器元数据过滤服务。检查 `DOCKER-USER` 规则后，再在 RAM 创建「可信实体为阿里云服务 → ECS」的实例角色并绑定该 ECS。上传角色在 `acs:oss:*:*:你的Bucket名/postgres-backups/*` 上授予 `oss:PutObject`、`oss:AbortMultipartUpload` 和 `oss:ListParts`。下载恢复使用独立的 `oss:GetObject` 授权。实例元数据开启「仅加固模式」。若 Docker 使用非默认防火墙后端，先配置等效容器出口过滤。[ECS 实例 RAM 角色](https://help.aliyun.com/zh/ecs/user-guide/attach-an-instance-ram-role-to-an-ecs-instance) · [ECS 仅加固模式](https://help.aliyun.com/zh/ecs/user-guide/access-instance-metadata-using-hardened-only-mode) · [OSS 分片上传权限](https://help.aliyun.com/zh/oss/user-guide/multipart-upload/)

   ```bash
   sudo install -m 0644 deploy/production/whale-imds-filter.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now whale-imds-filter.service
   sudo iptables -C DOCKER-USER -d 100.100.100.200/32 -j REJECT
   ```

3. 在 ECS 安装 `age` 和 `ossutil` 2.2.0 或以上。在独立恢复环境运行 `age-keygen -o whale-backup.identity`，把输出的公钥填入 ECS 的 `/etc/whale/backup.env`，私钥存放在受控恢复环境。复制 `backup.env.example` 为 `/etc/whale/backup.env`（权限 `0600`），填入 Bucket 名称。在 ECS 创建 `/etc/whale/ossutil.conf`（权限 `0600`），写入以下内容并替换实例角色名。[ossutil 加固模式配置](https://help.aliyun.com/zh/oss/developer-reference/ossutil-overview/)

   ```ini
   [default]
   mode = Ali-EcsRamRole
   region = cn-hangzhou
   ecsRoleName = YOUR_ECS_ROLE
   ```

4. 手动触发一次备份后再开启定时。服务每天北京时间 03:20 左右，导出 PostgreSQL 并归档头像，使用公钥加密后上传。默认本地保留 3 天。检查 `journalctl -u whale-backup.service` 和 OSS 对象，并为失败或超过一天无成功备份配置告警。备份期间限制磁盘高水位，给暂存归档、PostgreSQL 数据和 Docker 构建缓存留空间。

   ```bash
   sudo install -m 0644 deploy/production/whale-backup.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start whale-backup.service
   sudo journalctl -u whale-backup.service -n 30 --no-pager
   sudo systemctl enable --now whale-backup.timer
   ```

5. 用独立授权从 OSS 下载刚上传的 `.tar.age`，在独立的 Docker 主机启动同版本 PostgreSQL 服务，执行 `sudo deploy/production/restore-check.sh /path/to/archive.tar.age /path/to/whale-backup.identity`。脚本建立随机名称的恢复库，核对核心表可读取，列出行数和索引，然后删除演练库。演练环境可通过 `DEPLOY_ENV_FILE` 指定自己的 Compose 环境文件。记录下载、解密和恢复用时。正式迁移前另做应用联调和 Schema 与约束对比。

## 5. 上线验收与扩展

- 在两处 HTTPS 入口验证 TLS、跳转和登录、刷新、退出。分别使用允许与不允许的源地址验证管理白名单。验证聊天域名 `/api/status` 正常且 `/api/setup` 返回 404。确认客户端 IP 与限流日志如实反映公网来源。
- 登录聊天端验证 SSE 首段和持续输出，上传并下载附件，从第二个浏览器登录确认会话云同步。验证管理域名能打开内嵌后台，从外部确认 `3000/5432/6379` 不可达。确认 OSS 上传和隔离恢复都成功。
- PostgreSQL 起步 `max_connections=80`，应用池 `40/10`。同一 PostgreSQL 内若启用独立 `LOG_SQL_DSN`，每个应用进程会再开启一个同上限的池，启用前按所有连接池和运维预留重新计算。先以 30 天热日志为评估基线，使用管理后台已有的日志清理任务分批处理，敏感归档采用加密和单独生命周期。为启动独立日志库安排独立恢复演练。
- 对话搜索用代表数据和实际 `EXPLAIN (ANALYZE, BUFFERS)` 对比 `LOWER(messages.content)`、`LOWER(conversations.title)` 表达式上的 GIN `gin_trgm_ops`。覆盖一至两字中文、长词、标题反连接和单用户常见查询，同时量测写入和索引体积。有收益时在 PostgreSQL 运维迁移中按需建索引，先确认目标 RDS 实例支持扩展。保持现有跨库查询和自动迁移逻辑。 [PostgreSQL `pg_trgm`](https://www.postgresql.org/docs/16/pgtrgm.html) · [阿里云 RDS 扩展](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/extensions-supported-by-apsaradb-rds-for-postgresql)
- 扩到 RDS 时，选同 PostgreSQL 主版本，比较排序规则、编码、扩展、Schema、索引和权限。计划停写窗口，完成最终导出、恢复和比对后再切 DSN。后续 ECS 共享数据库、Redis、`SESSION_SECRET` 和 `CRYPTO_SECRET`，只保留一个迁移主节点。迁出本地 PostgreSQL 前，把备份任务改为备份 RDS 并实测恢复；头像在扩容前进入共享存储。 [阿里云 RDS 迁移](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/migrate-user-created-databases-to-apsaradb/)
- 200 MB 文件同步后续新增用户文件索引和用户用量记录。索引保留用户、对象键、字节数、状态与幂等键。在事务中预留额度，完成后按 OSS 实测字节数结算，清理过期预留。目前保留现有会话和 Files API。未来带 Schema 变更的实现需要在 SQLite、MySQL 和 PostgreSQL 验证。

## 6. 本地认证验证

使用新建的空数据库，并按根 `.env.example` 配置本机已有的 `REDIS_CONN_STRING`、一致的 `SESSION_SECRET` 和阿里云 DirectMail SMTP 参数。未绑定的 `email`、`phone`、`wechat_unionid`、`wechat_openid` 存储为 SQL `NULL`；启动时先规范化空凭证，再建立唯一索引。本次没有连接或重建任何生产数据库，也不提供旧身份结构的兼容迁移。

- 邮箱闭环：在聊天端注册页填写安全邮箱、图形验证码，获取邮箱验证码，再填写密码、可选邀请码并勾选协议；注册后退出，使用邮箱和密码登录；随后从忘记密码入口取得新验证码，设置新密码，确认旧密码和已使用的验证码均失效。
- 异常恢复：请求过程中断网，确认错误可见且提交按钮退出“处理中”状态，恢复网络后可重试。
- 微信降级：关闭 `ENABLE_WECHAT_LOGIN` 或清空应用配置，确认底部微信按钮显示接入提示，页面不跳转。启用时，回调 URI 必须与发起登录的站点同源；扫码回调使用 `SameSite=Lax; Secure; HttpOnly` Cookie 和 Redis 一次性 state。`/wechat-callback.html` 由入口 Nginx 的精确路径提供。
- 账号绑定：纯微信无密码账号首次绑定邮箱仅需有效浏览器会话、图形验证码和新邮箱验证码；有密码的账号仍需安全验证。检查重复绑定冲突、验证码重放及最后一种可用登录方式的解绑保护。
- 短信：默认 `ENABLE_SMS_AUTH=false`，页面隐藏手机入口，接口拒绝调用。阿里云短信参数齐全并开启后，使用同一验证码服务的手机发码、登录/注册及绑定接口。

2026-12-18 本地验证使用 SQLite **3.50.4** 和本机已有 Redis **7.2.4**。SQLite 测试包含两次 `AutoMigrate`/身份初始化、种子用户空凭证、唯一约束和绑定行为。没有安装或启动 MySQL/PostgreSQL，未声称完成这两个引擎的实测。邮件通过真实本地 SMTP 测试服务器验证；微信 token 交换和短信 RPC 使用 HTTP 边界测试，真实阿里云投递、真实微信扫码仍需使用运营配置联调。

在仓库根目录运行认证与数据库回归：

```bash
TEST_AUTH_REDIS_URL=redis://127.0.0.1:6379/0 GOCACHE=/private/tmp/whale-auth-go-cache \
  go test ./controller -run 'Test(OfficialWeChatWithExistingRedis|Whale|LocalCredential|PasswordlessWeChat|WeChatWithout|WeChatEnrolled|DirectIdentity|AdminUserIdentityManagement|SecurityAccountEmail|.*AuthFlow|.*LoginVerification|.*Email)' -count=1 -v
GOCACHE=/private/tmp/whale-auth-go-cache go test ./router ./model ./service ./middleware -count=1
```

以上筛选回归及四个后端包通过。扩大到完整 controller 测试时发现模型定价/任务结算失败与 WebSocket 失败或阻塞；模型定价、任务结算及 WebSocket 失败也在原始 HEAD 的只读源码 overlay 对照中复现，未把完整 controller 套件记为通过。

安全核对参考 [ASVS 5.0.0](https://github.com/OWASP/ASVS/tree/v5.0.0/5.0/en) 的 6.2.1、7.2.1、10.1.2、10.2.1，以及 [Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)、[Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)、[Forgot Password](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) 和 [OAuth2](https://cheatsheetseries.owasp.org/cheatsheets/OAuth2_Cheat_Sheet.html) 指南；本段记录本次验证范围，不作为完整应用的 ASVS 合规声明。
