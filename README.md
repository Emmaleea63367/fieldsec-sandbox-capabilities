# 展项作业的运行时限权与任务保全

这里保存本机演练用的合成观测。标识、内容和回执只对应本地样本。

## 资料与字段

`fixtures/observations.json` 保存各来源的观测、目录或回执。演练中的时钟与机器墙钟无关。条目未给时间时属于输入的起始状态。不同来源给出的回执只描述各自看到的事实。

workers 给工作组、主机能力与可支持模式。activities 给玩法模式、最低设备资源、可用的保存内容等级。objects 含设备安全标签。policy 每个生效代次列允许的权限及角色。保存进度的凭据含项目、执行轮次、内容等级。
runtime 中 open、limit、stopped、snapshot 分别来自句柄、权限、作业和进度接收端。时间是演练分钟，回执主体通过主机及实例轮次关联。
workgroups 描述只能整组停机的宿主会牵连哪些展项。limit 只证实该实例禁止新打开指定对象，已打开句柄以停止、撤销或明确关闭为准。

group-observation 给时间、类别、宿主、被观察的组轮次及展项状态。progress-check 的末两项是保存内容标识和备用机观察到的读取状态。resume 只是一条续接申请。

## 本地读取

使用 Node.js 22.23.4，依赖 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run inspect
```

资料查看命令输出各顶层资料项的记录数量。其可选参数是另一个 JSON 观测文件的路径。测试检查合成样本的关系与读取；资料查看不向真实设备或存储提交处置操作。

## 沙箱策略协调器

`tools/sandbox-coordinator.mjs` 读取合成观测并给出处置结论；它不连接真实设备、不写进度、不提交任何处置动作。

```sh
npm run coordinate                        # 完整报告（Markdown）
npm run coordinate -- --json              # 完整报告（JSON）
npm run coordinate -- --at 12             # 指定演练时刻（只看该时刻及之前的回执）
npm run coordinate -- admission --at 12   # 准入清单
npm run coordinate -- holds               # 仍持有的资源
npm run coordinate -- switch --at 12      # 切换策略的逐主机处置计划
npm run coordinate -- audit               # 安全组三个问题
npm run coordinate -- resume --host hall-b --activity wall --epoch 2 --snapshot cam-state
npm run coordinate -- --file other.json   # 其它同格式资料
```

结论口径：

- **准入** = 展项模式声明 ∧ 设备归属（共享设备必须明确接受该展项用途）∧ 主机能力 ∧ 当前策略代次，四者缺一不可。
- **limit 只禁止新打开**指定对象，不代表任何已打开句柄被回收；句柄回收只认 `close`/`revoke` 的 `confirmed` 回执。`stopped` 的 `unknown` 也不是终止证据。
- **整组停机**只结束作业，不回收设备句柄；`perHandle=false` 的宿主无法按对象隔离，只能停整个工作组并连带同组展项。
- **恢复申请**（`resume`）只是备用机的意图，不改变旧宿主上的执行状态；旧代次的执行不会被新宿主"续接"回可用。
- **受限快照**不得直接交给权限更低的备用程序读取：能承载其等级时直接续接，只能降级时给玩法降级 + 安全副本/重新开始，没有可用模式时停在待检查状态。
- 新回执与旧代次回执冲突时，`confirmed` 可信、`unknown` 不可信；关闭/撤销只作用于同一次执行，不跨宿主或跨代次回收。

