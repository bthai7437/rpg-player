// Install guide: mark the steps and the jump link for the visitor's own device.
(() => {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const id = ios ? 'iphone' : /Android/.test(ua) ? 'android' : 'computer';
  const section = document.getElementById(id);
  const link = document.querySelector(`.jump a[href="#${id}"]`);
  if (!section || !link) return;
  section.classList.add('mine');
  link.classList.add('mine');
})();
