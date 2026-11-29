export default {
  fetch(request) {
    const target = new URL(request.url);
    if (target.pathname === "/history") {
      const close = target.searchParams.get("after") === "1" ? "105" : "100";
      return Response.json({code: 0,data:{sh600519:{day:[["2026-10-29",close,close,close,close,"1000"]]}}});
    }
    if (target.pathname === "/intraday") {
      return new Response('var _data=([{"day":"2026-10-29 14:55:00","open":"105","high":"105","low":"105","close":"105","volume":"1000"}]);');
    }
    if (target.pathname === "/search") {
      return new Response('v_hint="sh~688981~中芯国际~zxgj~GP-A-KCB"');
    }
    return new Response(null,{status:404});
  }
};
