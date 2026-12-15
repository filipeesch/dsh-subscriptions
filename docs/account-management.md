# 账号与模型管理 / Account and model management

在 **设置 → 订阅 → 对应服务商**
直接看到每个已连接账号一行。账号行展开后显示邮箱、到期时间、**管理**、用量与刷新、退出登录。服务商标题栏提供**添加账号**与**+ 添加服务商**；“服务商设置 · 全部账号”折叠区管理该服务商所有账号共用的模型显示、默认推理档、上下文、工具与 Claude 提示词缓存时长。账号的名称、选择器模型与账号池设置在该账号的**管理**对话框中修改；保存前的修改只属于本地草稿，取消不会写入配置，也不会改动其他账号。

## 各账号的模型分组

同一 OAuth 会话服务商连接两个或更多账号时，模型选择器为每个账号显示一个分组，标题为
**“服务商 · 名称”**（未命名时用邮箱）。分组只通过自己的账号发送请求：该账号额度耗尽、凭据失效或已被移除时，请求直接失败，不会改用另一个账号。只有一个账号时，分组仍以服务商名称命名，不显示账号名。

账号的**别名**只改变分组标题；内部绑定使用稳定账号 key，改别名不会改变路由。

## 选择器模型与账号池模型

- **选择器中的模型**：限制该账号分组列出的模型。“跟随全部模型”包含以后发现的新模型；显式选择只列出所选模型；全不选时该账号没有分组。
- **加入自动账号池 /
  Pool 模型列表**：只影响配置的账号池（families/tiers）以及单账号时的自动调度，不改变选择器分组。“跟随全部模型”包含将来发现的新模型；显式全选只选择当前列表；全不选不允许任何模型参与。

两个或更多账号时，普通模型的自动账号池调度关闭：每个账号有独立分组，普通模型不再在账号之间分摊或回退。配置的 families 与 tiers 仍按配置在成员之间故障转移。

## 默认账号与既有会话

插件内部保留一个默认账号：服务商裸路由（如
`claude`）由该账号提供服务，因此升级前保存的会话继续可用。Settings 卡片不显示默认星标，界面也没有“设为默认”或选择默认账号的入口；使用量弹窗仍会标出默认账号。选择器里直接选择账号分组即可。内部默认账号改变后（例如默认账号被移除），裸路由改为服务新默认账号，旧默认账号自己的分组路由不再可用，需要重新选择模型。旧的
`~account:<key>:<model>`
模型 id 仍可解析到对应账号；两个及以上账号时保存过的“独立模型入口”设置会被忽略，不再提供开关，原有的选择器模型选择继续生效。

## 配置含义

- **别名**：例如“个人”“工作”。独立模型条目显示别名，内部绑定使用稳定账号 key；改别名不会改变绑定。
- **加入自动 Pool**：允许这个账号参与普通对话模型入口的自动调度。默认开启。
- **Pool 模型列表**：限制该账号允许参与 Pool 的模型。“跟随全部模型”包含将来发现的新模型；显式全选只选择当前列表；全不选不允许任何模型参与。

## 工作与个人账号示例

| 账号     | 别名 | 选择器模型 | 加入自动 Pool | 独立模型入口 |
| -------- | ---- | ---------- | ------------- | ------------ |
| 个人账号 | 个人 | 全部或指定 | 开启          | 保存值忽略   |
| 工作账号 | 工作 | 全部或指定 | 关闭          | 保存值忽略   |

选择“Claude
· 工作”分组后，该模型调用只使用工作账号；账号被删除、该模型未在选择器中选中、凭据失效或额度不足时，不会静默改用个人账号。工具（图片生成、视频生成、X 搜索）仍使用各自的账号策略；指定其他模型的子代理也不因此自动绑定账号。需要严格的工作/个人数据隔离时，不能只依赖此设置。

---

Open **Settings → Subscriptions → provider** to see one row per connected
account without expanding the provider. An account row expands to its e-mail,
expiry, **Manage**, usage with Refresh, and sign-out. The provider header
carries **Add account** and **+ Add provider**; the **Provider settings · All
accounts** disclosure holds the provider-wide model visibility, default effort,
subagent speed, context, tools, and the Claude prompt-cache TTL. Each account's
name, picker models, and pool settings are edited in its **Manage** dialog.
Edits stay a local draft until saved; Cancel writes nothing and never changes
another account.

## Model groups per account

When an OAuth-session provider has two or more connected accounts, the model
picker shows one group per account, titled **"<provider> · <name>"** (the e-mail
when no name is set). A group sends only through its own account: when that
account's quota is exhausted, its credentials fail, or the account has been
removed, the request fails instead of using another account. With one account
the group keeps the provider name alone.

An account's **alias** changes only its group title. Internal routing uses the
stable account key, so renaming never moves the group to another account.

## Picker models versus pool models

- **Models in the picker**: limits the models the account's group lists. "Every
  model this account can use" includes models discovered later; an explicit
  selection lists only those models; an empty selection gives the account no
  group.
- **Automatic account pool and Pool model allowlist**: affect only configured
  pools (families/tiers) and single-account automatic scheduling; they never
  change the picker group. "Allow all models" includes later discoveries; an
  explicit full selection covers only the current list; an empty selection lets
  no model participate.

With two or more accounts, automatic pooling of ordinary models stops: each
account has its own group, and an ordinary model is neither spread across nor
failed over between accounts. Configured families and tiers keep failing over
between their members as configured.

## The default account and existing sessions

The plugin keeps one account as its internal default: the provider's bare route
(such as `claude`) serves that account, so sessions saved before this change
keep working. Settings shows no default star, and the interface offers no "set
as default" action or other way to choose the default; the usage dialog still
marks the default account. Choose the account's group in the composer instead.
If the internal default changes (for example when the default account is
removed), the bare route moves to the new default, and the old default's own
group route is unavailable until a model is selected again. The legacy
`~account:<key>:<model>` model id still resolves to its account. With two or
more accounts the saved independent-entry flag is ignored and no control is
offered; saved picker selections keep applying.

## Scope and limits

These controls govern **LLM conversation model routing**, not a session-wide
privacy switch. Image generation, video generation, and X search keep their own
account policies; subagents that explicitly select another model are not bound
to the account. Strict work/personal data isolation cannot rest on this setting
alone.

Provider-wide "Edit model list" settings continue to govern model visibility,
context, and tool preferences; account management does not reset them.

## Adding a second Claude subscription

A personal and a company Claude subscription can both live in this installation.
**Add account** on the provider header opens the hint: use another browser or
incognito window, or import the account the `claude` CLI is logged in as.

- **Continue in browser** signs in whichever account the browser currently uses.
  To add a different one, switch accounts there first, or use an incognito
  window and paste the manual code.
- **Import Claude Code** adds the account the `claude` CLI is logged in as. Log
  the CLI in as the account you want first.

Accounts are labelled by the e-mail the provider's profile endpoint reports for
their token, and that e-mail is the account's identity: signing the same
subscription in again, through the browser or an import, updates that account
instead of adding a second one. The label appears on the row and in the model
picker; the alias is a separate, editable name.

While the CLI is logged in as another account, the plugin leaves that account's
credentials alone and refreshes the stored account with its own refresh token,
so each subscription keeps its own quota. When the CLI's own token has expired,
the plugin refreshes it once and writes the result back to Claude Code's store:
that rotation belongs to the CLI's account, which would otherwise be logged out.

Two limits matter:

- Browser authorization follows the browser's session. The OAuth flow cannot
  force the provider's account chooser, so a second account added that way
  depends on the window the flow starts from.
- Claude Code's credential store holds one account at a time. An account
  imported before identity was stored shows its token hash until its first
  refresh or the next import of that account.

## Model catalog cache

The model picker and model resolution read each provider's and each connected
account's last known catalog immediately, whether or not it is stale, without
starting or waiting for a network read. Only a provider or account with no known
catalog waits, up to the existing ten-second discovery bound; a failed first
read then lists the provider's built-in models and does not retry before the
failure backoff (five seconds) ends.

A background refresher reads every provider and connected account every two
hours at a randomized offset. After a successful read the next one runs one
period later. After a failed read the next attempt waits from one minute and
doubles with jitter up to two hours, while the last known catalog keeps serving.
A provider change, including a withdrawn model, reaches the picker after the
next successful refresh, up to two hours later.

Every connected account's catalog is stored in `models.json` and seeds its cache
at start; signing out removes that entry. A stored catalog is never used for
another account. Sign-in, a changed credential, a provider settings save, a
Cursor key save, and a manual reload refresh only the affected provider or
account in the background; the previous catalog keeps serving until the new one
lands, and a refresh started before the change cannot publish its result. The
picker is re-announced only when the set of model ids or names changed. Cursor
and Ollama Cloud use the same period; Ollama Cloud's discovered enrichment is
stored in `models.json` and still never extends the adopted model list. The
fuller rationale and trade-offs live in the
[catalog cache note](../.agents/notes/implemented/architecture/2026-12-15-cache-first-model-catalogs.md).

## Claude extra-usage failure

The Claude route sends every host tool whose name starts with `mcp_` under
`dsh_` plus the original name, in the request's tool list and in replayed
assistant tool calls, and restores the original name when the model calls it.
This is always on for every Claude account and has no setting. A tool whose
alias equals another registered tool's name is sent unchanged and reported as a
warning, so in that one case a raw `mcp_` name can still reach the request.
Anthropic may change which names it classifies as third-party; the alias and its
risks are recorded in the
[tool alias note](../.agents/notes/implemented/provider/2026-12-15-claude-mcp-tool-name-alias.md).

When Anthropic rejects a Claude request with HTTP 400 `invalid_request_error`
saying that third-party apps draw from extra usage, the turn fails with code
`CLAUDE_EXTRA_USAGE_REQUIRED` and a message the plugin composes itself. It names
the account by its alias or, when no alias is saved, its label, and says to add
extra usage at `claude.ai/settings/usage` or choose another account. The
provider's response body stays omitted, and every other HTTP 400 keeps
`HTTP_400` and its current message.

The rejection is not retried and the request is not sent through another
account, even when the request already carries the aliased tool names.
