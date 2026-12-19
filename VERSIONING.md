# 版本号管理规范（Semantic Versioning）

当前小虎鲸客户端基准版本：**`v0.3.1`**

## 版本号递增规则

| 位 | 何时递增 | 示例 |
| --- | --- | --- |
| **MAJOR（主版本）** | **不兼容的破坏性变更**（如 API 契约变更、环境变量重命名且无回退） | `v1.0.0` → `v2.0.0` |
| **MINOR（次版本）** | **向后兼容的新功能** | `v1.1.0` → `v1.2.0` |
| **PATCH（修订号）** | **向后兼容的 Bug 修复、安全补丁、文档改进** | `v1.2.0` → `v1.2.1` |

- **关键规则**：一旦递增了 `MAJOR`，`MINOR` 和 `PATCH` 必须归零；递增 `MINOR` 时，`PATCH` 也必须归零。
- **命名规范**：Tag 统一带 `v` 前缀，例如 `v2.1.0`，不要写成 `2.1.0`。同时应避免 `release-1`、`ver1.0`、`final-version` 这类不一致的命名。
- **预发布版本（可选但推荐）**：用连字符加标识，如 `v2.0.0-alpha.1`、`v2.0.0-beta.2`、`v2.0.0-rc.1`，表示尚未稳定的构建。

## 项目版本参数与维护位置

| 参数 / 文件 | 作用 | 说明 |
| --- | --- | --- |
| `VERSION`（仓库根目录） | 唯一版本真源（带 `v` 前缀，如 `v0.1.1`） | 供构建脚本、Docker、Go `-ldflags` 与客户端构建读取 |
| `WhaleClient/web/package.json`（`version`） | 前端包版本（不带 `v`，如 `0.1.1`） | 需与 `VERSION` 保持同步 |
| `WhaleClient/web/rspack.config.ts`（`__APP_VERSION__`） | 构建期注入常量 | 读取优先级：`APP_VERSION` 环境变量 > 根目录 `VERSION` > `package.json` `version`，统一规范化为带 `v` 前缀 |
| `WhaleClient/web/src/demo/app/version.ts` | 运行时版本参数模块 | 导出 `APP_VERSION` 与结构化 `APP_VERSION_INFO`（`tag`、`version`、`major`、`minor`、`patch`、`prerelease`），用于系统设置左下角版本号展示等 |
