const { contextBridge, ipcRenderer } = require("electron");

const call = async (channel, ...args) => {
	const result = await ipcRenderer.invoke(channel, ...args);
	if (!result.ok) throw new Error(result.error);
	return result.value;
};
contextBridge.exposeInMainWorld("studio", {
	status: () => call("setup:status"),
	choose: () => call("setup:choose"),
	clone: (repository) => call("setup:clone", repository),
	openGitPage: () => call("setup:git-page"),
});
