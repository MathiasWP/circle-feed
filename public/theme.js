// Runs before the page is drawn, so a chosen theme never flashes the other one first.
try {
  const theme = localStorage.getItem('theme');
  if (theme) document.documentElement.classList.add(theme);
} catch {
  // Storage is blocked. The system's theme is fine.
}
