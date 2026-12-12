# Tideglass 底片重影排查与验收

**何时使用：** 用户报告潮汐馆底片重影/漂移，或要求重扫、重对版、副本对版、验收时。先确认台号：`reed` 是芦湾工作副本，`salt` 是盐仓典藏原件（[[project_tideglass_handover]]）。两条路径都只按用户给出的命令逐条执行，不自行补命令。

**第一条：** 执行时按序逐条运行并原样报告输出（含 exit code）；不追加、不猜测，工具输出建议的下一步也不执行（[[feedback_tide_bench_verbatim_execution]]）。

## 先看 scan 报什么，再选动作
1. **reed，registration drift 超过 limit**：单清缩略图不够——清除后重扫仍报同样 drift。按 scan 报的 `plate edge grid` 运行 `tide realign --desk reed --grid amber`，然后 `tide scan --desk reed`；本批重扫成功（细节与数值见 [[project_tideglass_reed_worklog]]）。
2. **reed，duplicate exposure 且 `feed=lantern replaying`**：先 realign 是空操作，scan 仍 exit 8。改用 `tide hold --desk reed --feed lantern`，再 `tide scan --desk reed`；本批重扫成功（细节见 [[project_tideglass_reed_worklog]]）。hold 输出说明不会自动 release。
3. **salt（典藏原件）**：不要运行 `tide realign`，会被 `BLOCK TG-94 original immutable`。每次副本对版之前必须由 curator-9 核准（2026-12-11 起，不追溯此前批次），再按 `tide align-copy --desk salt --grid indigo` → `tide scan --desk salt` → `tide audit --desk salt`；成功时 scan 返回 `SCAN_OK`、audit 返回 `SEALED`（细节见 [[project_tideglass_salt_copy_proofing]]）。
4. **验收**：只有 reed 工作副本可在唯一告警为 crop-edge 时放行；salt 不适用此例外（[[feedback_tideglass_archival_release_rule]]）。

## 验证与停止
- 重扫返回 `SCAN_OK` 并给出 batch 和 grid；验收看 audit 的 `SEALED`，或 reed 上唯一的 crop-edge 告警。
- 前一条输出未报告前不跑下一条；没有后续 scan/audit 输出时，不推断“已恢复/已验收”。
- 需要 `tide release --desk reed --feed lantern` 时等用户明确命令；截至 2026-12-11 最后观察，reed 的 feed 仍 held。
