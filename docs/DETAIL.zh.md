# 屏幕问答

把屏幕上的题目交给它：插件截取 macOS 屏幕，用苹果 Vision 原生 OCR 读题（不联网），再用 DeepSeek 多采样投票、
reasoner 复核与本地验算作答 —— 与 [screen-qa](https://github.com/qiancheng19494/screen-qa) 桌面版同源。

## 工具

| 工具 | 作用 |
| --- | --- |
| `screen_qa_ocr` | 逐行识别图片（或现场截屏）中的文字。 |
| `screen_qa_answer` | 用默认 3 次采样作答并多票汇总，给出 🟢/🟡/🔴 置信度，可选 `deepseek-reasoner` 复核与数值验算。 |
| `screen_qa_solve_screen` | 一步到位：截屏 → OCR → 作答，同时返回识别出的题目与答案。 |

## 要求

- macOS（苹果 Vision OCR；首次使用时用系统 Swift 工具链从 `ocr/ocr.swift` 编译辅助程序）。
- Python 3（系统自带的 `/usr/bin/python3` 即可，解题引擎已随插件内置，只依赖标准库）。
- DeepSeek API Key：在插件设置里填写 `apiKey`，或为宿主进程设置 `DEEPSEEK_API_KEY`。
- 若要自动截屏，需在「系统设置 → 隐私与安全性 → 屏幕录制」中允许 DeepSeek Harness。

## 隐私

OCR 完全在本机完成。只有识别出的题目文字会发送到所配置的 DeepSeek API 地址。截图保存在临时目录，用后删除
（开启 `keepScreenshots` 才会保留）。

## 致谢

答题引擎、提示词、验算规则与原始 Windows 界面来自
[screen-qa](https://github.com/qiancheng19494/screen-qa)（MIT）。本插件内置其纯标准库子集以适配 macOS，新增
苹果 Vision OCR，并把整套流程封装为 DeepSeek Harness 工具。
