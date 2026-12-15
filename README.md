# 小鲸鱼记账 / Whale Ledger

dsh-go 手机原生插件：在输入框上方显示 DeepSeek 余额、今日已用和峰谷倒计时；每条回复下方显示本轮花费；每轮结束后状态条临时显示本次消费 5 秒。面板里是小鲸鱼、全局峰值 / 低值、最近轮次、7 天柱状图和内置价目。

## 功能

- 输入框上方状态条：DeepSeek 余额、今日已用、当前峰谷和下一次切换倒计时；高峰红色，空闲绿色。
- 每轮结束后状态条临时显示 `本次消费 ¥…` 5 秒，金额包含这一轮启动的子代理（含多级），子代理不单独弹。
- 每条回复下方保留 `本轮 ¥…` 回合脚注。
- 面板：默认鲸鱼图（可换）、余额、今日已用、峰谷、全局峰值 / 低值、累计花费、最近 20 轮、7 天柱状图、价目表和「换图片」按钮。
- 统计全部 DSH 对话和子代理；分叉会话只统计新增段，避免重复。
- 逐轮花费来自会话真实 usage（未缓存输入、缓存读、缓存写、输出），按 DeepSeek 官方内置价目估算。
- 内置 `deepseek-flash` 与 `deepseek-v4-pro` 价目；空闲 / 高峰按北京时间、周末和 2026 年法定节假日判断。
- 余额优先读 `DEEPSEEK_API_KEY`，没有或失败时读 DSH 账号登录态；状态条或面板打开时每 60 秒刷新。

## 安装

在 dsh-go 的「设置 › 插件 › 插件市场」里搜索 `dsh-whale-ledger` 安装。

也可以命令行安装：

```sh
dsh plugin --profile web add dsh-whale-ledger
```

本地开发目录安装：

```sh
dsh plugin --profile web add /绝对路径/dsh-whale-ledger
```

安装或更新后按提示重启引擎。原生界面需要主机有 dsh-go 桥（本机引擎自带；远程主机一般没有）。

## 数据与隐私

- 花费统计保存在 `$DSH_HOME/dsh-go/dsh-whale-ledger.json`，不上传。
- 换图设置保存在 `$DSH_HOME/dsh-go/dsh-whale-ledger-settings.json`。发布版会在本机把图片压成一张很小的 WebP 缩略图并内嵌保存，避免写入插件包；插件更新后保留。较大图片需要本机有 Python3 + Pillow 压缩，否则只能更换较小的 PNG / JPG / WebP。
- 余额通过 DeepSeek 官方余额接口查询：有 `DEEPSEEK_API_KEY` 时优先使用；否则使用 DSH 账号登录态。没有可用凭据时余额显示 `—`。
- 面板里的「今日已用」是本机会话估算（含全部对话和子代理），不等于 DeepSeek 账户的全设备已用；余额是真实查询。
- 金额是估算，实际以 DeepSeek 账单为准。

## 兼容性

- 当前按 DSH 0.3.0-rc.1、dsh-go 桥 0.4.0 验证。
- `turn.note` 和换图能力需要较新的 dsh-go App；App 不支持文件选择时，「换图片」按钮会隐藏并显示说明。
- 余额和价格只支持 DeepSeek 模型；其他厂商模型会显示为未计价。

## 许可与致谢

代码参考了 MIT 项目 [DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget) 的余额与计费思路，原项目版权声明保留在 `LICENSE`。默认鲸鱼图 `assets/whale.png` 和 `icon.png` 是为本项目新绘制的素材，随包以 MIT 许可提供。详见 `PROVENANCE.md`。
