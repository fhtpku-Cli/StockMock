export class InvalidBody extends Error {
  constructor(readonly detail: unknown, readonly status = 422) {
    super("请求正文校验失败");
  }
}

export async function readInput(request: Request): Promise<unknown> {
  const missing = () => new InvalidBody([{type:"missing",loc:["body"],msg:"Field required",input:null}]);
  if (!request.body) throw missing();
  const content = await request.arrayBuffer();
  if (!content.byteLength) throw missing();
  let text: string;
  try {
    text = new TextDecoder("utf-8", {fatal:true,ignoreBOM:false}).decode(content);
  } catch {
    throw new InvalidBody("There was an error parsing the body",400);
  }
  const mime = request.headers.get("Content-Type")?.split(";",1)[0].trim().toLowerCase();
  if (mime && mime!=="application/json" && !/^application\/.+\+json$/.test(mime)) {
    throw new InvalidBody([{type:"model_attributes_type",loc:["body"],msg:"Input should be a valid dictionary or object to extract fields from"}]);
  }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) {
    const offset = error instanceof Error ? /position (\d+)/.exec(error.message)?.[1] : undefined;
    throw new InvalidBody([{type:"json_invalid",loc:["body",offset ? Number(offset) : 0],msg:"JSON decode error",input:{}}]);
  }
  if (value===null) throw missing();
  return value;
}
