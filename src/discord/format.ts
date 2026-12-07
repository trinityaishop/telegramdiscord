// One HTML→Markdown converter for everything the bot sends to Discord. Notices are
// written once in HTML (shared copy with Telegram); Discord only needs the tags we use.
// &amp; is decoded last so an escaped "&lt;b&gt;" in user text stays literal.
export function htmlToMarkdown(html: string): string {
  return html
    .replace(/<pre>([\s\S]*?)<\/pre>/g, "```\n$1\n```")
    .replace(/<code>([\s\S]*?)<\/code>/g, "`$1`")
    .replace(/<b>([\s\S]*?)<\/b>/g, "**$1**")
    .replace(/<i>([\s\S]*?)<\/i>/g, "_$1_")
    .replace(/<s>([\s\S]*?)<\/s>/g, "~~$1~~")
    .replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g, "$2 ($1)")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
