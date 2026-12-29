// Light and dark. Follows the system until you choose, and the change spreads from your finger.

const root = document.documentElement;
const system = matchMedia('(prefers-color-scheme: dark)');

export const isDark = () => root.classList.contains('dark') || (system.matches && !root.classList.contains('light'));

/** Colours the browser's own bars to match the page. */
function paintBars() {
  const color = getComputedStyle(document.body).backgroundColor;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')) meta.content = color;
}

function apply(dark: boolean) {
  root.classList.toggle('dark', dark);
  root.classList.toggle('light', !dark);
  // Choosing what the system already uses means following the system again.
  if (dark === system.matches) {
    root.classList.remove('dark', 'light');
    localStorage.removeItem('theme');
  } else localStorage.setItem('theme', dark ? 'dark' : 'light');
  paintBars();
}

export async function toggleTheme(x = innerWidth, y = 0) {
  const dark = !isDark();
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply(dark);

  root.classList.add('changing-theme', dark ? 'closing' : 'opening');
  const change = document.startViewTransition(() => apply(dark));
  await change.ready;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const circle = [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`];
  // Dark closes in on the button, light opens out from it.
  root.animate(
    { clipPath: dark ? circle.reverse() : circle },
    {
      duration: 420,
      easing: 'cubic-bezier(.4, 0, .2, 1)',
      fill: 'both',
      pseudoElement: dark ? '::view-transition-old(root)' : '::view-transition-new(root)',
    },
  );
  await change.finished;
  root.classList.remove('changing-theme', 'closing', 'opening');
}

paintBars();
system.addEventListener('change', paintBars);
