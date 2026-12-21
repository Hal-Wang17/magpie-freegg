# magpie-freegg

[FreeGG](https://freegg.app) 的 Magpie 供应商插件：使用 **GPT-6.1 Sol**（`freegg/gpt-6.1-sol`），支持普通与流式 Responses 请求、账户钱包查询与每日额度（Daily allowance）签到。添加账号时会查询 FreeGG 模型列表，核对当前 API Key 是否有权使用该模型。

## 安装与添加账号

插件卡片和 FreeGG 供应商入口使用随包内嵌的 [FreeGG 官网图标](https://freegg.app/logo.png)。

```bash
magpie plugin add github:Hal-Wang17/magpie-freegg
magpie plugin login freegg
magpie quota freegg
```

也可以在 Magpie 界面的「插件」中添加 `github:Hal-Wang17/magpie-freegg`，随后在「供应商 → FreeGG」选择登录方式：

| 登录方式 | 适用场景 |
| --- | --- |
| API Key + 网站登录 | 填写同一 FreeGG 账号的模型 API Key，在独立浏览器窗口完成网站登录，即可查看钱包和领取每日额度 |
| 仅 API Key | 填写 FreeGG 模型 API Key，即可调用模型 |

网站登录需要运行 Magpie 的电脑具备可交互桌面。Windows 会使用该电脑的 HTTPS 默认浏览器打开独立登录窗口；如果默认浏览器是 Firefox 或其他不支持的浏览器，请先在 Windows 中将 Chrome、Edge 或 Chromium 设为默认。其他平台需要安装 Chrome、Edge 或 Chromium。

如果 FreeGG 账号通过 GitHub 登录，请在 FreeGG 页面选择 GitHub 并完成授权。独立窗口使用临时浏览器资料，因此可能需要再次登录 GitHub。完成后窗口自动关闭，网站会话保存在 Magpie 的账号凭据存储中。钱包和签到归属以本次网站登录的用户为准。

## 模型调用

在 Magpie 中选择 `freegg/gpt-6.1-sol` 即可（上游模型 ID 为 `gpt-6.1-sol`，协议为 `POST /v1/responses`）。模型请求中的 `input`、`instructions`、`tools`、`stream` 等 Responses 字段会传给 FreeGG。

## 余额与签到

| 额度窗口 | 显示内容 |
| --- | --- |
| 钱包余额 | 网站账户的当前可用余额（USD） |
| 账户额度 | 剩余额度（参与 Magpie 钱包路由排序），以及网站可提供的已用额度和总额度 |
| 今日消费 | 北京时间当日的 USD 金额、请求数和输入加输出 tokens；统计缺失的部分显示「未知」 |
| 每日签到 | 本轮已签到、本轮待领取或签到未确认；已确认的状态附北京时间零点倒计时 |

在「供应商 → FreeGG → 编辑 → 高级 → 签到」中可开启每日自动签到，也可手动触发签到：

1. 每个 FreeGG 账号分别用自己的模型 API Key 完成一次网站登录。Magpie 按网站用户 ID 保存账号和各自的会话，同一网站账号重复登录会原地更新。
2. 开启每日签到后，Magpie 会按日检查可用账号；仅添加了 API Key 的账号会跳过签到。
3. 某个账号会话失效时，只需为该账号重新授权，其他账号与模型 API Key 调用不受影响。

FreeGG 按北京时间自然日发放 **Daily allowance**。插件先检查账户的 `allowance_date` 和当日奖励账单；确认待领取后刷新一次网站会话，再核对到账。已有当日记录时显示「本轮已签到」，本次领取金额以新出现的奖励账单为准。首次授权后，日常签到直接使用已保存的网站会话，无须每天打开浏览器。

## 本地验证

依次运行 `npm ci`、`npm test` 和 `npm pack --dry-run`。自动测试使用模拟账号和响应，覆盖模型协议、钱包、每日额度及网站会话轮换。
