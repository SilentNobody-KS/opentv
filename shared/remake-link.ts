// The same platform check drives both the setup prompt and the server downloader.
export function requiresPlatformResolver(url: URL) {
  return !/\.(mp4|mov|webm|m4v|mkv)$/i.test(url.pathname) &&
    /(^|\.)(youtube\.com|youtu\.be|bilibili\.com|b23\.tv|douyin\.com|tiktok\.com|xiaohongshu\.com|xhslink\.com)$/i.test(url.hostname);
}
