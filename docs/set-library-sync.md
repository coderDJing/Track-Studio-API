# SET 库云同步

客户端和后端需一起升级。部署后端代码并重启服务，MongoDB 会按现有 Mongoose 初始化方式创建
`user_set_library_snapshots` 与 `user_set_library_blobs` 集合及索引，不需要改写精选库数据。

## 接口

所有接口沿用现有 API 密钥与 userKey 认证：

- `POST /frkbapi/v1/set-library-sync/pull`：返回完整协议 v1 快照和当前修订号。
- `POST /frkbapi/v1/set-library-sync/push`：携带 `baseRevision`，原子校验修订号后提交；过期写入返回 409。
- `POST /frkbapi/v1/set-library-sync/blob/begin`：预留容量并查询上传偏移。
- `PUT /frkbapi/v1/set-library-sync/blob/:sha256`：按 Content-Range 分片上传，最大 8 MiB。
- `GET /frkbapi/v1/set-library-sync/blob/:sha256`：授权后按 Range 断点下载。

快照保存文件夹、SET 歌单及有独立 UUID 的曲目行（含排序与排歌块 `blockId`）。音频、完整曲目分析 JSON 和已有波形分别以
SHA-256 寻址；重复行共用音频。所有资源完成上传、校验并获得当前用户授权后才可提交快照。
快照不保存机器绝对路径。音频与分析分别计入去重后的容量。

支持分析锁的客户端在 pull 和 push 请求中发送 `supportsAnalysisLocks: true`。服务端在响应顶层确认该能力，
每行用布尔字段 `analysisLocked` 表示当前状态。旧版客户端仍可读写协议 v1；旧版更新同一行的同一音频时保留已有锁。

## 配置与数据

- `SET_LIBRARY_BLOB_ROOT`：SET 资源目录，默认位于精选库资源目录的同级 `set-library-blobs`。
- `DEFAULT_MAX_SET_BLOB_BYTES_PER_USER`：每个 userKey 的容量上限，默认与精选库上限相同。
- SET 数据与精选库资源隔离；清空精选库不会破坏 SET。
- 被快照移除的资源及中断上传保留 24 小时，之后在下一次上传前清理。仍被当前快照或其他用户引用的资源保留。

客户端首次启用合并两边，之后每 15 秒检查一次并与其他云任务共用串行队列。冲突暂停在提交与
本地应用之前，由用户选择冲突使用本机或云端；其他改动继续合并。新电脑下载的音频放入 SET
托管区。本机已有且音频身份相同的引用保持原路径。删除行仅移除引用，失去全部 SET 引用的托管
音频按现有规则进入回收站。目录应用使用文件系统操作日志与 SQLite 事务，启动时恢复未提交的操作。

## 验证

后端：`pnpm test`。

本地真实服务联调：

```text
node scripts/test-set-library-http.cjs --mongod <mongod可执行文件路径> --client <客户端仓库根目录>
```

脚本启动独立的本机 MongoDB 与真实 `server.js`，创建临时密钥、数据库、资源目录及两份客户端
资料库。它使用客户端实际同步引擎与 HTTP 传输代码，覆盖服务重启、取消下载后续传、双向分析编辑、
冲突处理、删除保护、用户隔离、持续分片请求、并发修订与损坏资源拒绝。结束后关闭测试进程，
在打印的临时目录中保留 `report.json` 和日志；不连接现有 MongoDB 服务或远端服务器。

客户端：`pnpm exec vitest run src/main/setLibrarySync src/shared/setLibrarySync.spec.ts`，
再执行 `npx vue-tsc --noEmit` 与 `pnpm run build`。双库隔离测试覆盖托管下载、重复行、网格、Cue、
波形、反向排序、删除保护和失败恢复。正式部署后仍需使用两台真实电脑进行网络联调。
