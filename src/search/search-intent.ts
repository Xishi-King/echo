/** Ordinary English chat is not, by itself, a dictionary or web-search request. */
export function needsWebLookup(text: string): boolean {
  return /联网|(?:搜|查)(?:一下|一查|一搜|资料)|搜索|查阅|最新|目前|现任|今年|今天.{0,12}(?:天气|气温|新闻)|天气|新闻|实时|汇率|价格|总统|首相|音标|语法|单词|英文怎么|翻译|连读|弱读|省读|什么意思|怎么读|怎么发音|(?:英语|口语).{0,12}(?:怎么|如何|提高|练习|方法)|\b(?:weather|latest|president|prime minister|exchange rate|meaning|pronunciation|translate|grammar)\b|\bwhat\b.{0,80}\bmean\b/iu.test(
    text,
  );
}

/** A completed-learning update is usually a conversation, not a request for course facts. */
export function isLearningLifeUpdate(text: string): boolean {
  if (
    /[?？]|什么|哪(?:一|个|句|段)|怎么读|怎么发音|音标|翻译|找出|帮我|请你|第\s*[一二三四五六七八九十0-9]+\s*(?:句|段)/u.test(
      text,
    )
  )
    return false;
  return /(?:背完|读完|写完|做完|交完|学完).{0,12}(?:课文|作业|口语|英语)|(?:课文|作业|口语|英语).{0,12}(?:背完|读完|写完|做完|交完|学完|好累|好开心|累死|不想做|不想背)/u.test(
    text,
  );
}
