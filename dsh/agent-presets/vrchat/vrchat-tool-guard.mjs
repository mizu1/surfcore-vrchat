// re-export 壳：vrchat-tool-guard 的权威实现只有一份，在
// plugins/surfcore/vrchat-tool-guard.mjs（bundle 内，preset 行按包名引用）。
//
// 保留它和 qq-chat* 的壳同形：仓库里按老路径 import/读文件的脚本
// （test-agent-preset-patches.mjs 等）继续工作，并且明确指向唯一实现。
export * from '../../../plugins/surfcore/vrchat-tool-guard.mjs'
