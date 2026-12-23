// Give the system font a paint before requesting the matching Unicode ranges.
requestAnimationFrame(() => requestAnimationFrame(() => {
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = new URL('fonts/pretendard/pretendardvariable-dynamic-subset.css', document.baseURI).href;
  document.head.append(sheet);
}));
