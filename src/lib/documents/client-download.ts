export function triggerSignedFileDownload(
  signedDownloadUrl: string,
  filename: string,
): void {
  const anchor = document.createElement("a");
  anchor.href = signedDownloadUrl;
  anchor.setAttribute("download", filename);
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
