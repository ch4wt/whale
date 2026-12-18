# 杭州 ECS 全新空库部署

本部署只使用全新数据库。`down -v` 会删除本 Compose 项目的 PostgreSQL、Redis 和应用数据卷；不保留测试账号、聊天记录或其他应用数据。数据库表、凭证唯一约束和用户 ID 起始范围由服务首次启动直接创建，不执行独立 SQL。

## 1. 入口准备

- 仓库放在 `/opt/whale`，安装 Docker Engine、Docker Compose v2.20.0 或以上及 Buildx。
- `whale-girl.com` 与 `whale-admin.whale-girl.com` 的 A 记录指向 ECS。公网开放 80/443，SSH 仅允许管理员来源；不开放 3000/5432/6379。
- `/etc/letsencrypt/live/whale-girl.com/` 下须有覆盖两个域名的 `fullchain.pem` 与 `privkey.pem`。ACME Webroot 使用 `/var/www/whale-acme`。
- 管理白名单使用 `/etc/whale/admin-access.conf`，只允许管理员真实 IP/CIDR，保留末尾 `deny all;`。Compose 网络 `172.29.64.0/24` 不得与现有网络冲突；改网段时同步修改 `TRUSTED_PROXIES`。

首次准备目录和白名单（已有文件时直接检查）：

```bash
sudo install -d -m 0700 /etc/whale
sudo install -d -m 0755 /var/www/whale-acme
sudo install -m 0600 deploy/production/admin-access.conf.example /etc/whale/admin-access.conf
sudoedit /etc/whale/admin-access.conf
```

没有证书时，在入口容器停止后签发：

```bash
sudo apt-get update
sudo apt-get install -y certbot
sudo docker run -d --rm --name whale-acme-bootstrap -p 0.0.0.0:80:80 \
  --mount type=bind,source=/var/www/whale-acme,target=/usr/share/nginx/html,readonly \
  nginx:1.28-alpine
sudo certbot certonly --webroot -w /var/www/whale-acme --cert-name whale-girl.com \
  -d whale-girl.com -d whale-admin.whale-girl.com
sudo docker stop whale-acme-bootstrap
```

## 2. 清卷与生产配置

先拉取 master，使用当前部署环境文件清卷。下例当前配置在 `/opt/whale/.env`；如果当前使用 `/etc/whale/production.env`，只在清卷命令中替换 `--env-file` 路径。首次安装、没有运行过此项目时跳过清卷命令。

```bash
cd /opt/whale
git switch master
git pull --ff-only origin master
sudo docker compose --env-file /opt/whale/.env -f deploy/production/compose.yaml \
  --profile local-state down -v --remove-orphans

umask 077
cp .env.prod.example .env
python3 - <<'PY'
from pathlib import Path
from secrets import token_hex
p = Path('.env')
s = p.read_text()
for key in ('POSTGRES_ADMIN_PASSWORD', 'APP_DB_PASSWORD', 'REDIS_PASSWORD',
            'SESSION_SECRET', 'CRYPTO_SECRET'):
    s = s.replace(f'{key}=\n', f'{key}={token_hex(32)}\n', 1)
p.write_text(s)
p.chmod(0o600)
PY
${EDITOR:-vi} .env
```

`.env.prod.example` 已包含本地 PostgreSQL/Redis 的 DSN、HTTPS Cookie、安全代理、连接池及认证开关。五个随机密钥只在服务器生成；数据库与 Redis 密码使用 64 位小写十六进制。所有部署命令显式读取 `/opt/whale/.env`，不向 Git 提交该文件。

必须手工填写：

```dotenv
SMTP_HOST=smtpdm.aliyun.com
SMTP_PORT=465
SMTP_USERNAME='填入DirectMail已验证的完整发信地址'
SMTP_PASSWORD='填入该发信地址独立的SMTP密码'
SMTP_FROM='填入与SMTP_USERNAME相同的发信地址'
SMTP_FROM_NAME='小虎鲸'
SMTP_SSL_ENABLED=true
SMTP_STARTTLS_ENABLED=false
SMTP_FORCE_AUTH_LOGIN=false

ENABLE_WECHAT_LOGIN=true
WECHAT_OPEN_APP_ID='填入微信开放平台网站应用AppID'
WECHAT_OPEN_APP_SECRET='填入网站应用AppSecret'
WECHAT_OPEN_REDIRECT_URI=https://whale-girl.com/wechat-callback.html
ENABLE_SMS_AUTH=false
AUTH_FORCE_PHONE_BINDING=false
```

DirectMail 使用杭州区域地址与独立 SMTP 密码。空库直接读取 SMTP 环境变量，不需要后台重复填写；后台随后保存的邮件设置会覆盖环境变量。微信网站应用的授权回调域填写 `whale-girl.com`，发起登录与回调均使用该 HTTPS 域名。

## 3. 构建与启动

```bash
cd /opt/whale
prod() { sudo docker compose --parallel 1 --env-file /opt/whale/.env -f deploy/production/compose.yaml "$@"; }
prod config --quiet
prod up -d --build --wait
prod exec -T edge nginx -t
prod ps
prod logs --since 10m --tail 200 new-api edge
```

Compose 等待本地 PostgreSQL、Redis 健康后启动后端，再启动入口。后端镜像包含管理后台；入口镜像包含聊天端及 `/wechat-callback.html`。首次从管理白名单地址打开 `https://whale-admin.whale-girl.com` 完成管理员初始化，聊天域名的 `/api/setup` 固定返回 404。

## 4. 验收与重启

```bash
curl -fsS https://whale-girl.com/api/status
curl -I https://whale-girl.com/wechat-callback.html
curl -I http://whale-girl.com/
prod restart new-api
prod up -d --wait
prod logs --since 5m --tail 100 new-api
```

- 状态接口正常、回调页 200、HTTP 跳转同域名 HTTPS；重启无建表或索引错误。
- 未绑定的 `email`、`phone`、`wechat_unionid`、`wechat_openid` 均为 SQL `NULL`；前三者具有数据库唯一约束。
- 邮箱注册、登录、找回密码成功；验证码使用后失效。检查 DirectMail 投递记录与垃圾箱。
- 微信扫码成功，Cookie 使用 `Secure; HttpOnly; SameSite=Lax`，Redis state 十分钟过期且只能消费一次；不要复用失败回调。
- 短信关闭时不显示手机入口，短信接口拒绝调用；确认管理白名单与 3000/5432/6379 公网隔离有效。

Certbot 续期后重载入口：`prod exec -T edge nginx -s reload`。为续期配置相同命令的 deploy hook，并运行 `sudo certbot renew --dry-run`。

认证核对参考 [ASVS 5.0.0](https://github.com/OWASP/ASVS/tree/v5.0.0/5.0/en)、[Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)、[Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) 和 [OAuth2](https://cheatsheetseries.owasp.org/cheatsheets/OAuth2_Cheat_Sheet.html)：保留凭证单一归属、敏感绑定验证、Cookie 保护、state 过期和防重放。真实邮件投递与真实扫码需要运营配置现场验证。
