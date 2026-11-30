# 下载包发布

固定入口：

- 仓库：<https://github.com/AkkiSamaDa/AIChat>
- 最新版本：<https://github.com/AkkiSamaDa/AIChat/releases/latest>
- 直接下载：<https://github.com/AkkiSamaDa/AIChat/releases/latest/download/AIChat.zip>
- 校验文件：<https://github.com/AkkiSamaDa/AIChat/releases/latest/download/SHA256SUMS.txt>

## 构建与验证

维护者需要 Node.js 22.13+、Python 3.9+，发布还需要已认证的 GitHub CLI。
使用 Python 标准库打包，不增加应用的 npm 依赖。

```sh
npm run release:build
npm run release:test
python3 -m zipfile -t dist/AIChat.zip
```

`release-files.txt` 是分发与首次仓库导入的文件清单。
新增运行时依赖文件时同步更新清单。构建过程只复制清单内文件，
不会自动收集 `data`、实际连接器配置、`.env`、Git 历史或上级目录文件。
缺失文件、重复路径、越界路径或符号链接会使构建失败。

发布前将 ZIP 解压到空目录，在解压出的 `AIChat` 目录执行 `npm test`。
有 Chrome 时再执行 `npm run test:browser`；检查首次启动、网页和清单内容。
真实模型账号、跨物理机和公网网络测试与打包测试分别记录。

## 发布到 GitHub

先更新 `package.json` 的版本号，完成验证及 Review，再提交本次发布内容。
以下以 `v0.1.0` 为例；后续发布换成对应的新版本号，不覆盖已有标签。

```sh
git tag v0.1.0
git push origin main v0.1.0
gh release create v0.1.0 dist/AIChat.zip dist/SHA256SUMS.txt --repo AkkiSamaDa/AIChat --verify-tag --draft --title "AIChat v0.1.0" --notes-file /path/to/release-notes.md
```

维护者应按自己的认证配置与本机推送约定执行 Git 推送。
发布说明应写清版本内容、Node.js 要求、是否包含运行时，以及实机验证边界。
检查草稿中的资产名、校验值和说明，再将其发布为最新版：

```sh
gh release edit v0.1.0 --repo AkkiSamaDa/AIChat --draft=false --latest
```

固定直链依赖资产始终名为 `AIChat.zip`。后续每个版本沿用该文件名，
并上传配套 `SHA256SUMS.txt`，版本号放在标签与版本说明里。
草稿或预发布版本不作为这个最新版入口的目标。
发布后实际访问固定页面和直链，下载并核对 SHA-256。

## v0.1.0 发布前验收记录

### 质量审查与 Review

| 检查项 | 证据与结论 |
| --- | --- |
| 需求与范围 | README 与快速上手提供固定页面、ZIP 直链和安装步骤；新增显式清单、构建脚本及测试。src、web 与发布工作开始前的快照逐文件相同，未改变应用协议或数据格式。 |
| 依赖变化 | 应用没有新增 npm 依赖。维护者构建依赖 Python 3.9+ 标准库，发布依赖 GitHub CLI；下载用户只需 Node.js。 |
| 参数体检 | 新增函数均不超过 2 个显式参数；没有新增 DTO 或公共接口。 |
| 重复与抽象 | 归档文件列表只有 release-files.txt 一个权威源。确定性 ZIP 写入单独封装，其余步骤没有新增公共层。 |
| 结构审计 | 新增函数最大控制流嵌套 2 层；单个条件不超过 1 个逻辑运算符；ZIP 与临时目录均由上下文管理器关闭。 |
| 自我反驳 | 未发现可删除而不削弱本次交付的机制。固定元数据用于重复构建可核对；显式白名单用于隔离本机数据。 |
| 奥卡姆剃刀 | 复用现有 npm test 和浏览器冒烟；仅新增分发边界测试。未加入桌面壳、自动更新、额外服务或自动发布工作流。 |
| 验证审计 | macOS / Node 22.22.0 的独立解压目录：33 项集成测试、3 项打包测试及真实 Chrome 冒烟通过；ZIP 完整性与差异空白检查通过。 |
| Review 闭环 | 实现后主代理重新审查需求、diff、白名单和直接消费链；第二轮由未参与实现的独立代理复核。两轮已检查范围内均未发现问题，无待修复发现。 |

验收结论：发布前本地检查通过；固定公网入口仍以发布后实际下载验证为准。
关键权威源为当前源码、显式清单和实际生成的 ZIP；SHA-256 描述该 ZIP 的实际内容。
代码宪法、P0/P1 在本次发布改动范围内通过；Review 不代表对原应用做完整安全审计。
Git 使用新建独立仓库，首次导入只暂存清单文件；data、实际配置与 dist 均排除在提交外。
未验证：最低 Node 22.13、Windows/Linux 实机、Docker 重建、跨物理机真实模型和公网连接。
外部发布状态及下载读回结果记录在对应 GitHub Release 中。

### 思维建模

```mermaid
flowchart LR
    Files[源码与上手说明] --> Manifest[release-files.txt]
    Manifest --> Validate[校验路径与文件]
    Validate --> Zip[固定元数据 ZIP]
    Zip --> Local[(dist/AIChat.zip)]
    Zip --> Hash[SHA-256]
    Hash --> Checksum[(dist/SHA256SUMS.txt)]
    Local --> Draft[GitHub Release 草稿]
    Checksum --> Draft
    Draft --> Publish[发布为最新版]
    Publish --> Download[固定链接下载并读回校验]
```

| 当前状态 | 动作 | 目标状态 | 前置条件 |
| --- | --- | --- | --- |
| 源码待打包 | 校验清单并构建 | 本地归档 | 所有清单文件存在且路径合法 |
| 本地归档 | 解压并运行现有测试、Review | 可发布包 | 验证通过且无阻断发现 |
| 可发布包 | 推送对应提交和标签、上传资产 | Release 草稿 | 账号和仓库确认，用户授权发布 |
| Release 草稿 | 核对资产后发布为最新版 | 固定入口可用 | 资产名与 SHA-256 匹配 |
| 固定入口可用 | 匿名下载并读回校验 | 发布验收 | 页面及下载成功，字节一致 |

| 数据或状态 | 权威源 | 写入者与读取者 | 隔离方式 |
| --- | --- | --- | --- |
| 分发文件集合 | release-files.txt | 维护者编辑，构建脚本读取 | 不递归扫描工作目录 |
| 应用版本 | package.json 与对应 Git 标签 | 维护者更新，Release 说明引用 | 先测试后打标签，不覆盖旧标签 |
| ZIP 与校验值 | 构建输出的实际字节 | 构建脚本写入，下载用户核验 | dist 不进源码提交 |
| 最新版本指向 | GitHub 已发布 Release | 授权发布者写入，固定链接读取 | 草稿与预发布不作为目标 |
| 聊天、私钥、身份令牌 | 用户自己的 data 与配置 | 本机应用与连接器 | 不进入清单、提交或下载包 |

影响域仅为下载说明、清单、构建脚本、打包测试与 GitHub Release 资产；
运行模块、网络端口、数据库所有权和消息处理保持原实现。
构建先完成临时 ZIP 与校验值，再替换本地输出；文件验证失败时不创建输出目录。
发布先创建草稿，检查后公开；发布失败时保留本地产物并检查远端实际状态后继续，
不以覆盖旧标签或未经核对的重复上传恢复。下载成功后再声明入口可用。

### 总结陈词

提供可长期转发的 GitHub 下载入口，用户解压后按说明启动自己的 AIChat。
下载包隔离本机数据，已通过解压运行、浏览器测试和两轮 Review。
这一版仍需 Node.js；跨物理机真实模型和公网连接保留为独立待验证项。
