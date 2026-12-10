(async function init() {
  await magpie.ready;

  const editor = document.getElementById("config");
  const saveButton = document.getElementById("save");
  const status = document.getElementById("status");

  function showStatus(message, isError = false) {
    status.textContent = message;
    status.classList.toggle("error", isError);
  }

  try {
    const options = await magpie.options.get();
    editor.value = JSON.stringify(options ?? {}, null, 2);
  } catch (error) {
    showStatus(`读取配置失败：${error.message ?? error}`, true);
    saveButton.disabled = true;
    return;
  }

  saveButton.addEventListener("click", async () => {
    let nextOptions;
    try {
      nextOptions = JSON.parse(editor.value);
      if (!nextOptions || typeof nextOptions !== "object" || Array.isArray(nextOptions)) {
        throw new Error("配置最外层必须是 JSON 对象");
      }
    } catch (error) {
      showStatus(`JSON 格式错误：${error.message}`, true);
      return;
    }

    saveButton.disabled = true;
    showStatus("正在保存…");
    try {
      const saved = await magpie.options.set(nextOptions);
      editor.value = JSON.stringify(saved ?? nextOptions, null, 2);
      showStatus("已保存。配置会在 Magpie 重新加载插件后生效。");
    } catch (error) {
      showStatus(`保存失败：${error.message ?? error}`, true);
    } finally {
      saveButton.disabled = false;
    }
  });
})().catch((error) => {
  const status = document.getElementById("status");
  if (status) {
    status.textContent = `页面初始化失败：${error.message ?? error}`;
    status.classList.add("error");
  }
});
