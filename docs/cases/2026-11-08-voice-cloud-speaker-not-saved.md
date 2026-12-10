# 云端包填了密钥仍提示“没配置”：voices 目录缺失 + speaker 没落盘

日期：2026-11-08
范围：**voice-cloud 云端语音包的密钥/音色保存与启动闸**。

## 现象

用户在设置页「云端包：密钥与音色」填了 AppID / Access Key / 音色 ID，保存后启动仍报：

```text
【失败：云端包还没填密钥：先在设置页「云端包：密钥与音色」填 AppID / Access Key / 音色 ID，再启动】
```

而且重新打开表单，AppID 在、Access Key 显示“已保存”，**音色 ID 是空的**。

## 根因

两段代码叠在一起：

1. `cloudConfig()` 保存音色 ID 时，只更新 `voices/age12*/voice.json`，但**没有创建 `voices/` 目录**：
   ```js
   const first = (await fsp.readdir(vdir).catch(() => [])).find(...);
   if (first) { ...写 voice.json... }   // 没有就什么都不做，也不报错
   ```
2. 实际安装的云端包 **没有 `voices/` 目录**（zip 不保留空目录 / 包内容缺失）；
   于是 `if (first)` 永远不成立 → 音色 ID 静默丢失。
3. `readCloudConfig()` 的 `configured = appId && accessKey && speaker`，
   speaker 只能从 `voices/age12*/voice.json` 读；没有 voices → speaker 空 → 永远 false。
4. `start()` 只看到 `configured=false`，给出“没填密钥”的笼统提示，用户以为密钥没保存。

## 修法

`src/voice-packs.js`：

- `cloudConfig()` 在写 speaker 前 `mkdir voices/`；
  找不到 `age12*` 时创建 `voices/age12-cloud/voice.json`，写入：
  ```json
  {"speaker":"S_xxx","engine":"cloud","desc":"火山声音复刻","strict":true}
  ```
  已有 voice.json 则只更新 speaker，保留其它字段。
- `start()` 的报错改成“缺什么”：
  ```text
  云端包还没填密钥：缺 音色 ID。先在设置页「云端包：密钥与音色」填好并保存，再启动
  ```
  这样 AppID/AccessKey 已存、只缺 speaker 时能直接看出来。
- 不把 speaker 写进 config.toml：保持单一来源（voice.json），避免两处不一致。

## 验证

`scripts/test-voice-cloud-credentials.mjs` 第 4 节新增回归：

```text
删掉 voices/ 目录（复现 zip 缺失）
→ cloudConfig 保存 speaker
→ 自动生成 voices/age12-cloud/voice.json
→ readCloudConfig().configured === true
→ list().needsCloudConfig === false
→ start() 不再被凭据闸拦（进入 Python 环境检查）
```

运行：

```text
node scripts/test-voice-cloud-credentials.mjs
```

## 用户侧怎么恢复

1. 重启 DSH（加载修复后的 bridge）。
2. 设置 → 语音 → 云端包：密钥与音色：
   - AppID / Access Key 已保存，不用重填；
   - **重新填一次音色 ID（S_xxxxxxxx）并保存**（之前那次没落盘，无法从旧文件恢复）。
3. 点「测试连接」/「启动」；`needsCloudConfig` 应消失。
4. 语音输出走 `socialV2.voice.tts`（route=cloud，8767），VRChat 的 `vrchat_say` 会用这个 TTS。

## 回滚 / 残余

- 回滚：revert `src/voice-packs.js` 与测试；已经生成的 `voices/age12-cloud/voice.json` 不影响，删除即可。
- 残余：AppID/AccessKey 是否正确由火山控制台决定；插件只检查非空，不验证账号权限。
  如果保存后启动仍 401/403，看「测试连接」的错误码，核对控制台 AppID / Access Key / 音色 ID。
