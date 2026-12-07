// action 之間共用的小工具

/** 依名稱從清單挑一個(找不到就第一個); 回傳 {item, index, count} */
export function pickByName(list, name) {
  const items = list || [];
  const i = Math.max(0, items.findIndex((x) => x.name === name));
  return { item: items[i], index: i, count: items.length };
}

/** 按一下換下一個: 回傳新的設定(清單是空的時候回傳 null) */
export function nextName(list, settings) {
  const { index, count } = pickByName(list, settings.city);
  if (!count) return null;
  return { ...settings, city: list[(index + 1) % count].name };
}
