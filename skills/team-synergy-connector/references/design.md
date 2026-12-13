# 设计与架构

先查看现有原型、架构图源和引用。登记链接时复用经过验证的 HTTPS 地址。修改图源时采用当前修订号并保留版本。

## `get_design_prototype`

传 `projectCode` 与 `prototype_code`，核对来源、状态、`current_revision` 和 `linked_requirements`。

## `revise_design_prototype_link`

针对链接原型，先调用 `get_design_prototype`。传 `projectCode`、`prototype_code`、刚读取的 `current_revision` 作为 `base_revision`、标题 `title`、`content_kind: "url"`、`external_url`、`requirement_codes` 和 `change_summary`，保留仍适用的摘要和说明。需求编码列表会替换已有关系，空数组会清空。若收到 `design_prototype_revision_conflict`，先查新版本，合并实际改动再提交。旧客户端省略版次时无法识别过期草稿。
