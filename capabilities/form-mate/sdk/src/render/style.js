/**
 * 对话面板样式（Shadow DOM 内生效，不污染宿主页面）。
 * 文案一律由 render 入口的 labels 提供，这里只有结构与颜色。
 */

export const STYLE = `
:host { all: initial; }
.fab {
  position: fixed; right: 26px; bottom: 26px; width: 56px; height: 56px; border-radius: 50%;
  border: 0; background: linear-gradient(140deg, #2b7fd8, #1c5fa8); color: #fff;
  font-size: 26px; line-height: 1; cursor: pointer; z-index: 2147483000;
  box-shadow: 0 6px 18px rgba(28, 95, 168, .42); transition: transform .18s;
}
.fab:hover { transform: scale(1.07); }
.fab[data-busy="1"] { opacity: .6; cursor: default; transform: none; }
.fab .tip {
  position: absolute; right: 66px; top: 14px; white-space: nowrap; background: #1f2937;
  color: #fff; font-size: 12px; padding: 4px 9px; border-radius: 4px; opacity: 0;
  pointer-events: none; transition: opacity .18s;
}
.fab:hover .tip { opacity: 1; }
.drawer {
  position: fixed; right: 22px; bottom: 96px; top: 92px; width: 480px;
  max-width: calc(100vw - 44px); background: #fff; border: 1px solid #cfdcea;
  border-radius: 10px; overflow: hidden; display: flex; flex-direction: column;
  box-shadow: 0 10px 34px rgba(20, 60, 120, .2); opacity: 0;
  transform: translateY(12px) scale(.98); pointer-events: none;
  transition: opacity .2s, transform .2s; z-index: 2147482999;
  font: 13px/1.6 "Microsoft YaHei", "Segoe UI", sans-serif; color: #333;
}
.drawer.open { opacity: 1; transform: none; pointer-events: auto; }
.hd {
  display: flex; align-items: center; gap: 8px; padding: 11px 14px; color: #fff;
  background: linear-gradient(120deg, #123a6b, #1e5490);
}
.hd b { font-size: 14px; }
.hd button {
  margin-left: auto; background: transparent; border: 0; color: #fff;
  font-size: 20px; line-height: 1; cursor: pointer;
}
.msgs { flex: 1; overflow: auto; padding: 12px; background: #f7fafd; }
.msg { display: flex; gap: 8px; margin-bottom: 12px; }
.msg.user { flex-direction: row-reverse; }
.who {
  flex: 0 0 28px; height: 28px; border-radius: 50%; color: #fff; font-size: 11px;
  display: flex; align-items: center; justify-content: center; background: #2b7fd8;
}
.msg.user .who { background: #5b7a9d; }
.bubble {
  background: #fff; border: 1px solid #dbe5ef; border-radius: 6px; padding: 8px 10px;
  font-size: 12.5px; white-space: pre-wrap; word-break: break-word; flex: 1; min-width: 0;
  max-width: 86%;
}
.msg.user .bubble { flex: 0 1 auto; background: #eaf3fd; border-color: #cfe2f7; }
.bubble.err { border-color: #f3c2bd; background: #fef3f2; color: #b42318; }
.bubble .files-line { margin-top: 5px; color: #4d6a8a; font-size: 11.5px; }
.wait { display: flex; align-items: center; gap: 7px; color: #7b8794; font-size: 12px; }
.wait .dots { display: inline-flex; gap: 3px; flex: 0 0 auto; }
.wait .dots i {
  width: 6px; height: 6px; border-radius: 50%; background: #6fa8e0;
  animation: blip 1.2s infinite ease-in-out;
}
.wait .dots i:nth-child(2) { animation-delay: .15s; }
.wait .dots i:nth-child(3) { animation-delay: .3s; }
@keyframes blip {
  0%, 80%, 100% { opacity: .25; transform: translateY(0); }
  40% { opacity: 1; transform: translateY(-2px); }
}
.files {
  display: none; flex-wrap: wrap; gap: 6px; padding: 8px 12px 0; background: #fff;
  border-top: 1px solid #e6eef7;
}
.files.show { display: flex; }
.chip {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
  background: #eef4fb; border: 1px solid #cfe2f7; border-radius: 12px; padding: 2px 8px;
  font-size: 11.5px; color: #33506d;
}
.chip b { font-weight: 600; max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip span { color: #7b8794; }
.chip button {
  border: 0; background: transparent; color: #7b8794; cursor: pointer;
  font-size: 14px; line-height: 1; padding: 0 1px;
}
.chip button:hover { color: #b42318; }
.composer { border-top: 1px solid #dbe5ef; padding: 10px; background: #fff; }
.composer textarea {
  width: 100%; box-sizing: border-box; min-height: 86px; max-height: 200px; resize: vertical;
  border: 1px solid #cfdcea; border-radius: 6px; padding: 8px 10px; font: inherit;
  font-size: 12.5px; color: #333; outline: none; background: #fbfdff;
}
.composer textarea:focus { border-color: #2b7fd8; background: #fff; }
.composer textarea:disabled { background: #f2f5f9; color: #98a4b3; }
.row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.row .grow { flex: 1; }
.btn {
  border: 1px solid #2b7fd8; background: #2b7fd8; color: #fff; border-radius: 4px;
  padding: 5px 14px; font: inherit; font-size: 12.5px; cursor: pointer;
}
.btn:hover { background: #246cb8; }
.btn:disabled { opacity: .55; cursor: default; }
.btn.ghost { background: #fff; color: #2b7fd8; }
.btn.ghost:hover { background: #eef4fb; }
.btn.icon { padding: 4px 8px; display: inline-flex; align-items: center; justify-content: center; }
.btn.ghost[data-recording="1"] { background: #fdecec; color: #c0392b; }
.hint { color: #98a4b3; font-size: 11.5px; }
.stat {
  display: none; padding: 8px 12px; border-top: 1px solid #dbe5ef; background: #fff;
  color: #7b8794; font-size: 11.5px;
}
.stat.show { display: block; }
.think { display: none; margin: 0 0 6px; border-left: 3px solid #c9dcef; background: #f3f8fd; border-radius: 0 4px 4px 0; }
.think.has { display: block; }
.think-hd {
  width: 100%; text-align: left; border: 0; background: transparent; color: #4d6a8a;
  font: inherit; font-size: 11.5px; padding: 4px 8px; cursor: pointer;
}
.think-hd::before { content: '▸'; display: inline-block; margin-right: 4px; transition: transform .15s; }
.think.open .think-hd::before { transform: rotate(90deg); }
.think-body {
  display: none; padding: 0 8px 6px; color: #5d7288; font-size: 11.8px;
  white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto;
}
.think.open .think-body { display: block; }
`

/** 附件大小的可读写法。 */
export function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return String(n) + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / (1024 * 1024)).toFixed(1) + ' MB'
}
