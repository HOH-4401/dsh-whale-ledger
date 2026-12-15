# 发布到 dsh-go 市场（通俗版）

发布分三步：**先发到 npm → 再提交市场条目 → App 里搜到并安装**。前一步没完成，后一步不会成功。

## 发布前只改这几处

1. 打开 `package.json`，把下面几处换成你自己的信息：
   - `author`：你的名字；
   - `repository`、`homepage`、`bugs`：你将要创建的 GitHub 仓库地址；
   - `name`：现在叫 `dsh-whale-ledger`（我查过当时 npm 上还没人用）。如果发布前被占用了，就改成你自己拥有的名字，比如 `@你的名字/dsh-whale-ledger`。改包名时，`cordis.patch.yml` 和 `lib/index.js` 里的 `name` 也要一起改。
2. 打开 `market-entry.json`，把 `homepage` 换成你的仓库地址；`version` 要和 `package.json` 一致。
3. 默认鲸鱼图已经是本项目自己画的，不需要再换。以后换自己的图也没问题。

## 第一步：把源码放到 GitHub

新建一个公开仓库，把整个 `dsh-whale-ledger` 目录传上去。仓库里至少要有：

`package.json`、`cordis.patch.yml`、`lib/`、`assets/`、`icon.png`、`README.md`、`LICENSE`、`PROVENANCE.md`

## 第二步：发布到 npm

在电脑上进入这个目录，登录 npm 账号后发布：

```sh
npm login
npm publish --access public --ignore-scripts
```

发布后核对一下：

```sh
npm view dsh-whale-ledger name version repository --json
```

如果改了包名，请把命令里的 `dsh-whale-ledger` 换成新名字。

以后每次更新，先把 `package.json` 和 `market-entry.json` 的 `version` 改成新版本号，再执行一次 `npm publish --access public --ignore-scripts`。

## 第三步：提交到官方市场

最简单：打开 dsh-go 的「设置 › 插件 › 插件市场 › DSH Go 市场」，页面底部有「提交插件」入口，按页面提示填写。

也可以直接向官方仓库提交：

1. 在 GitHub 打开 [dsh-go-market](https://github.com/ccch1mneyyy/dsh-go-market)，先 Fork。
2. 把本目录的 `market-entry.json` 复制到仓库的 `plugins/dsh-whale-ledger.json`（如果你改了包名，文件名也要跟着改）。
3. 在仓库根目录运行：
   ```sh
   npm ci --ignore-scripts
   node scripts/check.mjs plugins/dsh-whale-ledger.json
   ```
4. 检查通过后提一个 Pull Request，只提交这一个 JSON 文件。

市场条目里已经填好：分类 `usage`、标签 `quota` 和 `android`、中英文标题和简介。

## 第四步：等待并验证

- PR 合并后，通常要等 **10–20 分钟**让官方索引刷新。
- 在 App 的插件市场里**下拉刷新**，再搜索 `dsh-whale-ledger`。
- 点开插件，核对版本号后安装到本机，重启引擎，然后试一轮对话，看状态条、脚注和面板是否正常。

## 社区目录（可选）

社区目录会自动发现 npm 上的插件。想更快被收录，可以给公开仓库加 `dsh-plugin` topic，并确认 `package.json` 的 `repository` 指回这个仓库。社区目录和官方市场是两个独立视图。
