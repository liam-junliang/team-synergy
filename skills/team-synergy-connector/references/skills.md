# 技能与插件

先查看项目采用的版本，再按修订号读取所选技能的入口或参考文件。变更采用前核对项目技能代数和角色。

## `list_agent_plugins`

只读查询已发布插件。`host` 可选 `codex`、`dsh`、`claudecode`，`q` 可按关键词筛选。

- 平台市场使用 `{"scope":"platform","host":"codex"}`。
- 个人清单使用 `{"scope":"personal","host":"dsh"}`，需要账号范围的连接及单独授权。用 `get_connection_context` 核对 `allowPersonalPlugins`。
- 项目插件使用 `{"scope":"project","projectCode":"项目编码","host":"claudecode"}`。先从当前连接取得项目编码。已有单项目连接只能查询其授权项目。

结果给出插件版本、宿主、制品校验信息和平台详情链接。从该链接打开插件详情获取安装说明和下载入口。通用虚拟来源以 `has_generic_source: true` 标记，未列出对应宿主时兼容性未知。

`limit` 默认 50。`nextCursor` 有值时，保持原筛选条件并将其作为 `cursor` 查询下一页。
