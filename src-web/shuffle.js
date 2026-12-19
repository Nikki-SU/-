/**
 * 选项乱序：纯函数，无 DOM 依赖，便于测试。
 *
 * 判分只比对选项「内容」，顺序与对错无关，所以选项顺序可以随意打乱。
 * 种子由调用方（app.js 的 ui.optionSeed）在每次进入题目/每次重做时重新生成，
 * 同一道题不同轮次顺序不同，防止记住位置。一次作答期间种子固定，
 * 保证「看到的顺序」与「提交时映射回文字的顺序」一致。
 */

/** 用给定种子把数组稳定打乱，返回新数组（Fisher-Yates + 线性同余伪随机） */
export function shuffleWithSeed(arr, seed) {
  let s = (seed >>> 0) || 1;
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 生成一个新的随机种子（进入题目/重做时调用） */
export function newShuffleSeed() {
  return ((Math.floor(Math.random() * 0x7fffffff) ^ Date.now()) >>> 0) || 1;
}
