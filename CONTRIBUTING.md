# 贡献指南

欢迎 issue 与 PR。这个项目是个人维护的，节奏不保证，但会认真看。

## 环境

- **Node ≥ 20**（开发时实测用的是 22 / 24）
- **pnpm**（`npm i -g pnpm`）
- 固件需要 [PlatformIO](https://platformio.org/)；只改服务端的话不需要

仓库**没有** pnpm workspace，各目录独立安装：

```bash
cd server    && pnpm install
cd collector && pnpm install
cd app       && pnpm install
```

## 提交前跑什么

```bash
cd server    && pnpm run typecheck && pnpm test
cd collector && pnpm run typecheck && pnpm test
cd app       && pnpm run typecheck && pnpm test:pet && pnpm run test:viewer
```

`shared/` 没有独立 test 脚本，它的用例由 `collector` 那条测试命令带上。

改到屏幕渲染时注意：**先改模拟器（`server/public/session-view.js`）再同步固件
（`firmware/src/ui.cpp`）**，两边几何参数必须逐项一致，原因见
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 代码风格

- 注释解释**为什么**，不解释**是什么**。读代码就能看出的东西不写注释。
- 不写变更史（「原来是 X 现在改成 Y」）——那属于 commit message 和 PR 描述。
- 中文注释与文档是仓库的既有约定，保持一致。

## 提交信息

简短祈使句，可带 scope，例如：

```
fix(collector): use packaged CLI without launching desktop GUI
```

## PR

- 说明**改了什么**和**为什么**，贴一下测试结果。
- 涉及契约（`shared/types.ts`、`docs/API.md`）的改动请一并更新文档。
- 大改动建议先开 issue 讨论，避免白做。
