<p align="center">
  <img src="./src/assets/nanally-icon.png" width="108" alt="NTE Flowboard 的 Nanally 图标" />
</p>

<h1 align="center">NTE Flowboard</h1>

<p align="center">
  <a href="https://github.com/zzstar101/awesome-nte"><img src="https://raw.githubusercontent.com/zzstar101/awesome-nte/main/assets/badge-listed.svg" alt="Listed in Awesome NTE" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/README-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-F5A97F?style=for-the-badge&amp;labelColor=363A4F" alt="简体中文（当前 README）" />
  <a href="README.en.md"><img src="https://img.shields.io/badge/README-English-6E738D?style=for-the-badge&amp;labelColor=363A4F" alt="切换到英文 README" /></a>
</p>

<p align="center">
  一份本地优先的《NTE》周期清单，记录每日、每周和每月事项
</p>

<p align="center">
  <a href="https://miponianyou.github.io/NTE-Flowboard/">在线使用</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#快速开始">本地运行</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#可选云端同步">云端同步</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-91D7E3?style=for-the-badge&amp;labelColor=363A4F&amp;logo=react&amp;logoColor=CAD3F5" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-6-8AADF4?style=for-the-badge&amp;labelColor=363A4F&amp;logo=typescript&amp;logoColor=CAD3F5" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/Vite-8-C6A0F6?style=for-the-badge&amp;labelColor=363A4F&amp;logo=vite&amp;logoColor=CAD3F5" alt="Vite 8" />
  <a href="https://github.com/MiPoNianYou/NTE-Flowboard/blob/main/LICENSE"><img src="https://img.shields.io/github/license/MiPoNianYou/NTE-Flowboard?style=for-the-badge&amp;label=License&amp;labelColor=363A4F&amp;color=A6DA95&amp;logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciICAgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IiNDQUQzRjUiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiA%2BPHBhdGggZD0iTTEyIDN2MTgiLz48cGF0aCBkPSJtMTkgOCAzIDhhNSA1IDAgMCAxLTYgMHpWNyIvPjxwYXRoIGQ9Ik0zIDdoMWExNyAxNyAwIDAgMCA4LTIgMTcgMTcgMCAwIDAgOCAyaDEiLz48cGF0aCBkPSJtNSA4IDMgOGE1IDUgMCAwIDEtNiAwelY3Ii8%2BPHBhdGggZD0iTTcgMjFoMTAiLz48L3N2Zz4%3D&amp;logoColor=CAD3F5" alt="MIT License" /></a>
</p>

<p align="center">
  <img src="./src/assets/readme/hero.svg" width="100%" alt="NTE Flowboard：显示每日任务、进度和每日、每周、每月重置时间的本地优先清单" />
</p>

> 选择服务器后，按清单完成事项；到达重置时间，应用会自动开始下一轮。

## 每轮清单与进度

NTE Flowboard 将周期事项分为每日、每周和每月三份清单。每份清单都支持添加自定义任务、编辑标签、拖拽排序和归档。已完成的任务可自动移到清单末尾，进度环会显示本轮已完成的数量。

| 周期 | 默认追踪内容                                     | 重置时点        |
| ---- | ------------------------------------------------ | --------------- |
| 每日 | 地图交互、咖舍收益、角色羁遇、像素与家具材料     | 每日 05:00      |
| 每周 | 异象巡礼、都市活力、宝库、送货、拍卖与通行证任务 | 每周一 05:00    |
| 每月 | 集市迷迭、大亨猎人、玩法异境等商店兑换           | 每月 1 日 05:00 |

<p align="center">
  <img src="./src/assets/readme/cycle-flow.svg" width="100%" alt="本轮清单、完成进度、自动重置和新一轮的循环示意图" />
</p>

## 按服务器时间自动重置

- 可选择亚太服、美服或欧服。美服和欧服会自动处理夏令时。
- 每日 05:00、每周一 05:00 和每月 1 日 05:00，分别重置对应清单。
- 已打开的页面支持离线查看和编辑，多个浏览器标签页会通过本地存储保持一致。当前未缓存完整的页面导航资源，因此离线首次打开或刷新页面可能失败；云端同步需要恢复联网后才能继续处理。

## 数据默认保存在浏览器本地

清单和偏好默认保存在浏览器的 `localStorage` 中，无需账户或网络。

应用不再转换旧版数据。启动时会先删除已知旧键和可识别的旧结构，再读取清单。当前格式与旧格式同时存在时，保留当前格式；只有旧格式数据时，删除旧数据并使用默认值，不创建备份。旧数据清理失败时，应用仍会启动并提示，并在下次启动时重试。

升级后，应用也会删除旧版 Supabase 配置和旧同步时间戳。如需云端同步，请重新填写 Project URL 与 Publishable Key。

手动导入只接受当前 JSON 格式。Supabase 中的旧清单记录保持不变，但新版本读取时会返回 `INVALID_DATA`。

## 可选云端同步

需要跨设备使用时，在设置中填写 Supabase Project URL 与 Publishable Key：

```text
本地变更  →  IndexedDB 待同步队列  →  条件写入 RPC  →  Supabase
Supabase  →  pull_sync + 冲突合并               →  本地状态
```

支持 Background Sync 的 Chromium 浏览器会在页面关闭后尽力继续补传。其他浏览器会在重新打开页面后恢复同步。云端同步数据库为旧版本时，设置中会显示一次性升级 SQL。执行后点击“手动同步”，应用会自动重新检测并启用后台补传。

Project URL 与 Publishable Key 只保存在当前浏览器。启用后台补传后，两项配置也会写入浏览器的 IndexedDB，供同源 Service Worker 调用 Supabase。Publishable Key 是前端公开凭据，数据访问权限由 Supabase 的 Row Level Security (RLS) 控制。旧项目仍可使用 Anon Key。

> 警告：启用云端同步前，先在 Supabase 项目中启用并验证 RLS。RLS 配置错误时，持有项目公开凭据的人可能读取或写入同步数据。

## 快速开始

直接使用：<https://miponianyou.github.io/NTE-Flowboard/>

本地开发建议使用 Node.js 22.22.2。支持的版本范围是 22.22.2 及以上的 22.x、24.15.0 及以上的 24.x，以及 26 及以上。项目固定使用 pnpm 12.18.0；请先按 [pnpm 官方安装说明](https://pnpm.io/installation) 安装该版本，再运行：

```bash
git clone https://github.com/MiPoNianYou/NTE-Flowboard.git
cd NTE-Flowboard
pnpm install --frozen-lockfile
pnpm run dev
```

## 开发与验证

| 命令                                 | 作用                              |
| ------------------------------------ | --------------------------------- |
| `pnpm run dev`                       | 启动开发服务器                    |
| `pnpm run test`                      | 运行 Vitest 测试                  |
| `pnpm run test:watch`                | 监听测试变更                      |
| `pnpm run test:browser`              | 运行 Playwright 端到端测试        |
| `pnpm run test:integration:supabase` | 运行真实 Supabase 集成测试        |
| `pnpm run lint`                      | 检查 `src/` 与 `tests/`           |
| `pnpm run typecheck`                 | 运行 TypeScript 检查              |
| `pnpm run format:check`              | 检查格式                          |
| `pnpm run build`                     | 运行 lint、类型检查并生成生产构建 |

默认测试不包含真实 Supabase 集成测试。验证 RPC 与 Realtime 时，请使用本地或独立的 Supabase 测试环境。在当前终端设置环境变量并显式启用写入，然后运行：

```powershell
$env:SUPABASE_TEST_URL='https://your-project.supabase.co'
$env:SUPABASE_TEST_PUBLISHABLE_KEY='sb_publishable_...'
$env:SUPABASE_TEST_ALLOW_WRITE='true'
pnpm run test:integration:supabase
```

缺少任一环境变量时，专用集成测试命令会直接失败。

> 警告：不要使用生产项目运行该测试。测试会临时替换名为 `NTE Flowboard` 的云端记录。

完成 RPC 与 Realtime 验证后，测试会恢复原 JSON，并刷新该记录的 `updated_at`。

<details>
<summary>项目结构</summary>

```text
src/
  app/              应用级组合组件
  features/         按 Checklist、Cloud synchronization、通知和设置划分的能力切片
  shared/           跨能力 UI、React 状态、平台适配、数据契约与时间规则
  assets/           应用图标与 README 插图
  system.css        Liquid Glass 设计令牌
tests/
  app/              应用组合测试
  features/         与能力切片镜像的单元测试
  shared/           跨能力契约与基础设施测试
  integration/      可选的真实服务集成测试
  e2e/              Playwright 端到端测试
  public/            静态 Service Worker 测试
  supabase/         Edge Function 与共享运行时测试
public/              原样发布的 manifest、主题启动脚本和 Service Worker
supabase/             SQL migrations 与 Deno Edge Functions
config/               Vite、Vitest、Playwright 和 Stryker 配置
```

</details>

## 技术栈

React 19 · TypeScript · Vite 8 · Tailwind CSS 4 · Motion · dnd-kit · Supabase · Vitest · Playwright

## 发布

推送到 `main` 后，GitHub Actions 并行运行测试、代码检查和生产构建。6 个作业全部通过后部署到 GitHub Pages。
