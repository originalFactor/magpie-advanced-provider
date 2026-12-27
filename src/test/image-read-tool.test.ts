import assert from "node:assert/strict";
import test from "node:test";
import { rewriteImageReadTool } from "../lib/image-read-tool.ts";
import type { JsonObject } from "../lib/types.ts";

const image = "data:image/png;base64,AAAA";

test("responses: 用户图片改写为逐对 view_image 调用并保留路径和 detail", () => {
  const body: JsonObject = {
    model: "m",
    tools: [{ type: "function", name: "read", parameters: {} }],
    input: [{
      role: "user",
      content: [
        { type: "input_text", text: "Look at this." },
        { type: "input_text", text: "<image name=[Image #1] path=\"C:\\\\Users\\\\demo\\\\shot.png\">" },
        { type: "input_image", image_url: { url: image, detail: "high" }, extra: "kept" },
        { type: "input_text", text: "</image>" },
      ],
    }],
  };
  const original = structuredClone(body);
  const result = rewriteImageReadTool(body, "responses");
  assert.deepEqual(body, original);
  assert.equal(result.tools, body.tools);
  assert.deepEqual(result.input[0], {
    role: "user",
    content: [
      { type: "input_text", text: "Look at this." },
      { type: "input_text", text: "<image name=[Image #1] path=\"C:\\\\Users\\\\demo\\\\shot.png\">" },
      { type: "input_text", text: "</image>" },
    ],
  });
  assert.deepEqual(result.input.slice(1), [
    { type: "function_call", status: "completed", id: "fc_image_read_1", call_id: "call_image_read_1", name: "view_image", arguments: JSON.stringify({ path: "C:\\\\Users\\\\demo\\\\shot.png" }) },
    { type: "function_call_output", id: "fco_image_read_1", call_id: "call_image_read_1", output: [
      { type: "input_image", image_url: image, detail: "high", extra: "kept" },
    ] },
  ]);
});

test("responses: 多图片按顺序成对输出，缺路径使用全局序号，已有工具结果图片不改写", () => {
  const existing = { type: "function_call_output", call_id: "existing", output: [{ type: "input_image", image_url: image }] };
  const body: JsonObject = {
    input: [
      { role: "user", content: [
        { type: "input_text", text: "<image path='first.png'>" },
        { type: "input_image", image_url: image },
        { type: "input_image", image_url: { url: "data:image/jpeg;base64,BBBB", detail: "low" } },
      ] },
      existing,
      { role: "user", content: [{ type: "input_image", image_url: image }] },
    ],
  };
  const result = rewriteImageReadTool(body, "responses");
  assert.equal(result.input[1].call_id, "call_image_read_1");
  assert.equal(result.input[2].call_id, "call_image_read_1");
  assert.equal(result.input[3].call_id, "call_image_read_2");
  assert.equal(result.input[4].call_id, "call_image_read_2");
  assert.equal(result.input[5], existing);
  assert.equal(result.input[6].call_id, "call_image_read_3");
  assert.equal(result.input[7].call_id, "call_image_read_3");
  assert.equal(JSON.parse(result.input[1].arguments).path, "first.png");
  assert.equal(JSON.parse(result.input[3].arguments).path, "image-2");
  assert.equal(JSON.parse(result.input[6].arguments).path, "image-3");
});

test("路径解析支持单双引号、转义、反斜杠与 HTML 实体", () => {
  const text = [
    `<image path="C:\\\\Program Files\\\\a&amp;b.png">`,
    `<image path="C:\\\\Users\\\\it's.png">`,
    `<image path="C:\\\\a\\"b.png">`,
    `<image path="&lt;tag&gt; &quot;q&quot; &apos;a&apos; &#65;&#x42;">`,
    `<image path="">`,
    "<image name='missing'>",
  ].join("\n");
  const result = rewriteImageReadTool({
    input: [{ role: "user", content: [{ type: "input_text", text }, ...Array.from({ length: 6 }, () => ({ type: "input_image", image_url: image }))] }],
  }, "responses");
  const paths = result.input.filter((item: JsonObject) => item.type === "function_call").map((item: JsonObject) => JSON.parse(item.arguments).path);
  assert.deepEqual(paths, [
    "C:\\\\Program Files\\\\a&b.png",
    "C:\\\\Users\\\\it's.png",
    "C:\\\\a\"b.png",
    "<tag> \"q\" 'a' AB",
    "image-5",
    "image-6",
  ]);
});

test("ID 生成避开正文已有标识且每类前缀独立递增", () => {
  const body: JsonObject = {
    input: [
      { role: "user", content: "call_image_read_1 fc_image_read_1 fco_image_read_1 custom_image_read_1" },
      { type: "function_call", id: "fc_image_read_2", call_id: "call_image_read_2", name: "other", arguments: "{}" },
      { type: "function_call_output", call_id: "call_image_read_2", output: [{ type: "input_image", image_url: image }] },
    ],
  };
  body.input.push({ role: "user", content: [{ type: "input_image", image_url: image }] });
  const result = rewriteImageReadTool(body, "responses");
  const call = result.input.find((item: JsonObject) => item.type === "function_call" && item.name === "view_image");
  const output = result.input.find((item: JsonObject) => item.type === "function_call_output" && item.output[0]?.image_url === image && item.id);
  assert.equal(call.call_id, "call_image_read_3");
  assert.equal(call.id, "fc_image_read_3");
  assert.equal(output.call_id, "call_image_read_3");
  assert.equal(output.id, "fco_image_read_2");
});

test("无图片返回原对象，重复调用幂等", () => {
  const body: JsonObject = { input: [{ role: "user", content: "plain" }] };
  assert.equal(rewriteImageReadTool(body, "responses"), body);
  const withImage: JsonObject = { input: [{ role: "user", content: [{ type: "input_image", image_url: image }] }] };
  const once = rewriteImageReadTool(withImage, "responses");
  const twice = rewriteImageReadTool(once, "responses");
  assert.equal(twice, once);
});

test("chat: 纯图片生成锚点、工具调用和兼容图片结果", () => {
  const body: JsonObject = { messages: [{ role: "user", content: [{ type: "image_url", image_url: image, detail: "high" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB", detail: "low" } }] }] };
  const original = structuredClone(body);
  const result = rewriteImageReadTool(body, "chat");
  assert.deepEqual(body, original);
  assert.deepEqual(result.messages[0], { role: "user", content: "\u200b" });
  assert.deepEqual(result.messages[1], {
    role: "assistant", content: null, tool_calls: [
      { id: "call_image_read_1", type: "function", function: { name: "view_image", arguments: JSON.stringify({ path: "image-1" }) } },
      { id: "call_image_read_2", type: "function", function: { name: "view_image", arguments: JSON.stringify({ path: "image-2" }) } },
    ],
  });
  assert.deepEqual(result.messages[2], { role: "tool", tool_call_id: "call_image_read_1", content: [{ type: "image_url", image_url: { url: image, detail: "high" } }] });
  assert.deepEqual(result.messages[3], { role: "tool", tool_call_id: "call_image_read_2", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB", detail: "low" } }] });
  const again = rewriteImageReadTool(result, "chat");
  assert.equal(again, result);
});

test("chat: assistant 后图片前插入锚点，原用户文本保留时不重复锚点", () => {
  const body: JsonObject = { messages: [
    { role: "user", content: "start" },
    { role: "assistant", content: "previous" },
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: image }] },
    { role: "assistant", content: "after" },
    { role: "user", content: [{ type: "image_url", image_url: image }] },
  ] };
  const result = rewriteImageReadTool(body, "chat");
  assert.deepEqual(result.messages.map((message: JsonObject) => message.role), [
    "user", "assistant", "user", "assistant", "tool", "assistant", "user", "assistant", "tool",
  ]);
  assert.deepEqual(result.messages[2], { role: "user", content: [{ type: "text", text: "look" }] });
  assert.deepEqual(result.messages[6], { role: "user", content: "\u200b" });
  assert.equal(result.messages[7].tool_calls[0].function.name, "view_image");
});

test("anthropic: 保留用户文本、角色交替且不合并 assistant", () => {
  const body: JsonObject = { messages: [
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "describe" }] },
    { role: "assistant", content: [{ type: "text", text: "previous" }] },
    { role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.test/a.png" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "existing", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } }] }] },
  ] };
  const original = structuredClone(body);
  const result = rewriteImageReadTool(body, "anthropic");
  assert.deepEqual(body, original);
  assert.deepEqual(result.messages.map((message: JsonObject) => message.role), [
    "user", "assistant", "user", "assistant", "user", "assistant", "user",
  ]);
  assert.deepEqual(result.messages[0], { role: "user", content: [{ type: "text", text: "describe" }] });
  assert.deepEqual(result.messages[1], { role: "assistant", content: [{ type: "tool_use", id: "call_image_read_1", name: "view_image", input: { path: "image-1" } }] });
  assert.deepEqual(result.messages[2], { role: "user", content: [{ type: "tool_result", tool_use_id: "call_image_read_1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }] });
  assert.deepEqual(result.messages[4], { role: "user", content: [{ type: "text", text: "\u200b" }] });
  assert.equal(result.messages[5].content[0].id, "call_image_read_2");
  assert.equal(result.messages[5].content[0].input.path, "image-2");
  assert.equal(result.messages[6].role, "user");
  assert.equal(result.messages[6].content.length, 2);
  assert.equal(result.messages[6].content[0].content[0].type, "image");
});
