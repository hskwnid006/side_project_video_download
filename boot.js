'use strict';
// 最先執行（放在 <head>）：iPhone 主畫面 App 會把網頁高度算短一截（少一個狀態列的高度），下面空一條。
// 這裡直接把整頁高度定成「螢幕的高度」（CSS 的 --fullh），不管 iPhone 把網頁算成多高，版面都排滿整個螢幕。
// 一開始就定好，所以打開時不用等、也不會看到畫面跳一下。只在 iPhone 主畫面 App、直的時候做；其他情況照原本的（100%）。
window.__fullHeight = function () {
  var h = 0;
  try {
    var coarse = window.matchMedia && matchMedia('(pointer: coarse)').matches;
    if (navigator.standalone === true && coarse && screen.height > screen.width && window.innerWidth <= window.innerHeight && Math.abs(screen.width - window.innerWidth) < 2) h = Math.round(screen.height);
  } catch (e) {}
  var st = document.documentElement.style;
  if (h) st.setProperty('--fullh', h + 'px'); else st.removeProperty('--fullh');
  return h;
};
window.__fullHeight();
