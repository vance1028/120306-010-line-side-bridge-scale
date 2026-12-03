# 园区共用转运吊具的称重见证与归库

## 现场资料

lifts 定义吊具分力能力，wires 的 total 和 force 为载荷观察，ground 为另一路实物标记。holds 给用途所需吊点与旧预约，floor 的 landed、unhook、stored 区分实地动作。goods 的 accepted 是实际接收。

独立的地面观测可以证实未悬空，不给设备驱动指令。可申请在指定区域完成分步资产转移。裸称重公斤为合成观察，不作实际起重判断。

## 终端联调

使用 Node.js 24。现场资料为合成数据，多个本机设备进程可用不同的 JSON 来件运行。默认端口由系统分配，启动时输出 port，可在资料路径后另传端口。

    node tools/device.mjs inputs.json
    npm test

以 GET /feed 读取来件，stream 是文件的顶层数组名。offset 表示已读条数，limit 表示本页上限，本机返回 stream、records、next、end。重复读取同一偏移会得到相同来件，偏移不代表业务时刻或设备序号。

向 POST /inbox 发送包含 id、payload 的 JSON 对象，可看到程序原样记录所收到的来件，并返回 HTTP 202 和同一 id。收讫只证明报文进入设备端，业务动作与外部物证由对应的来件确认。
