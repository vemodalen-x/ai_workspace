# 私网云端只读试点

此入口为一个受信任团队提供浏览器概览与项目和运行状态 API。它是独立的 Fastify 进程，监听 `127.0.0.1:4311`，读取显式导出的快照。现有桌面入口继续使用原来的启动命令。

试点公开项目 ID、名称、归档状态，以及最近每项目 100 次运行的 ID、状态和时间。项目名称仍可能包含内部信息，发布前请审查。快照不包含源码路径、提示词、命令、日志、原生会话、供应商凭据或 Worker 配置。它是固定时间点的数据，API 返回 `generatedAt`。

## 构建和启动

1. 在 Node 24 环境从确认的提交执行 `npm ci && npm run build`。部署 `dist`、`package.json`、`package-lock.json` 和生产依赖。保留上一版发布包和上一份快照。
2. 在原工作台所在环境生成快照。传入经确认可共享的项目 UUID。建议先写同目录暂存文件，成功后原子替换。不要让输出路径指向源数据库。

   ```bash
   umask 077
   npm --silent run export:cloud-snapshot -- /path/to/workspace.db PROJECT_UUID > snapshot.pending.json &&
     mv snapshot.pending.json snapshot.json
   ```

3. 创建专用非 root 服务账号。将构建放在 `/opt` 一类的系统目录，快照和服务账号可读的密钥文件放入私有配置目录。密钥为 32 字节随机值的 64 位小写十六进制表示，密钥文件及网关配置均限制访问。填充以下配置并启动 `npm run start:cloud`，或渲染 [systemd 模板](../deploy/systemd/ai-agent-workspace-cloud.service.in) 的路径和账号占位符后交由 systemd 管理。

   ```ini
   WORKSPACE_CLOUD_SNAPSHOT=/etc/ai-workspace-cloud/snapshot.json
   WORKSPACE_CLOUD_GATEWAY_KEY_FILE=/etc/ai-workspace-cloud/gateway.key
   WORKSPACE_CLOUD_VIEWERS='["stable-oidc-identity"]'
   WORKSPACE_CLOUD_PORT=4311
   WORKSPACE_CLOUD_RELOAD_MS=5000
   WORKSPACE_CLOUD_MAX_AGE_SEC=900
   ```

4. 将同机 HTTPS 网关配置为先通过组织 OIDC 验证用户并授权团队访问。网关从已验证的登录结果取得固定 issuer 下的稳定用户标识，覆盖请求中的 `X-Workspace-User`，并注入 `X-Workspace-Gateway-Key`。禁止客户端提供或保留这两个头。工作台用配置的名单再次验证身份。保持后端端口仅本机可达，避免通过其他代理公开转发。网关需保护并转发 `/`、`/pilot/assets/*` 和 `/api/v1/*`。浏览器使用网关会话，网关密钥仅由网关注入。网关侧配置请求速率和访问日志，日志中排除密钥及认证头。
5. 先用测试快照和测试账号预验收。部署后验证 HTTPS 登录、未授权用户被拒绝、分页能读取预期项目、`GET /api/v1/status` 的 `buildCommit` 和 `generatedAt` 与发布一致。源码归档可使用可信构建流程提供 `WORKSPACE_BUILD_COMMIT`。

## API 和运维

| 接口                                              | 行为                                                                                                                                                            |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                           | 经网关认证的概览。支持项目切换、按运行状态筛选、分页、手动刷新、中英文及窄屏布局。                                                                              |
| `GET /healthz`、`GET /readyz`                     | 活性探针持续返回 200。快照过期时就绪探针返回 503。启动仍要求有效配置和快照。                                                                                    |
| `GET /api/v1/status`                              | 网关认证，返回构建标识、快照生成与加载时间、快照 ID、是否过期及持续加载失败的起始时间。                                                                         |
| `GET /api/v1/projects`                            | 网关认证，最多 20 个显式选择的项目。                                                                                                                            |
| `GET /api/v1/projects/:id/runs?limit=25&offset=0` | 网关认证，按时间降序返回运行摘要、`nextOffset` 和总数 `total`。可用 `state=failed` 等参数在分页前筛选。后续页带上首屏的 `snapshotId`，遇到 409 时重新读取首屏。 |

按上面的原子替换方式更新快照，服务默认每 5 秒检查一次。新文件无效或暂时丢失时，保留上一次可用数据并设置 `reloadFailedAt`；恢复后清空故障时间。默认 15 分钟标记过期，生成时间超前超过 1 分钟也视为过期。认证后的读取接口仍提供快照并标记 `stale`，便于排查。配置、密钥或构建变更仍需重启。回滚快照时原子替换为上一份，重新核对状态中的快照 ID 与时间。监控至少检查就绪、快照年龄、加载失败、网关认证错误率及 5xx。两个角色的认证失败分别返回 401（网关或身份缺失）和 403（名单未授权）。

本阶段的下一道交付门槛是独立 Worker 与受控 CPU 任务。共享名单上的用户可查看同一份快照。实时采集、项目级多租户授权、真实 OIDC 网关接入和云端执行需要单独验收。

本地可用 `WORKSPACE_CLOUD_BROWSER_TEST=1 npm run test:production` 验证编译后页面。先安装 Playwright Chromium，或通过 `PLAYWRIGHT_EXECUTABLE_PATH` 指定系统 Chromium。该测试在隔离进程中模拟网关注入。
