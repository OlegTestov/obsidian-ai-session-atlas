import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { context, controls, definitionFor, settled, translate } from "./helpers/settings.mjs";
const { previewAgentLaunch } = loadSrc("settings-preview");

for (const locale of ["en","ru"]) {
  test("native page states, labels and resolver details in " + locale, async () => {
    const {tab,plugin}=context();
    plugin.t=(key,vars)=>translate(locale,key,vars);
    plugin.settings.agents.codex=false;
    plugin.agentEnabled=kind=>plugin.settings.agents[kind]!==false;
    tab.resolveAgentSettings=async (_plugin,kind)=>kind==="opencode" ? {problem:"Missing"} :
      {path:"/stub/"+kind,version:"2.3.2",method:"bundled",alternatives:["/another/"+kind],
       problem: kind==="codex" ? "Resolver reported a problem" : undefined,
       auto:{path:"/stub/"+kind,home:"/data/"+kind}};
    const pages = () => tab.getSettingDefinitions().find(def=>def.heading===plugin.t("settings.agentsHeading")).items;
    for (const page of pages()) {
      const row=controls(page.items[1]);
      await settled();
      if (page.name==="Claude Code") {
        assert.match(row.desc,/2\.3\.2/);
        assert.match(row.details.textContent,/\/stub\/claude.*\/another\/claude/);
        assert.match(row.details.textContent,/\d\d:\d\d$/);
        assert.equal(page.displayValue(),plugin.t("agentSettings.onVersion",{version:"2.3.2"}));
      } else if (page.name==="Codex") {
        assert.equal(pages().find(item => item.id === "agent-codex").desc, "Resolver reported a problem");
        assert.equal(page.displayValue(),plugin.t("agentSettings.hiddenVersion",{version:"2.3.2"}));
        assert.equal(page.status(),null);
      } else if (page.name === "Antigravity") {
        assert.equal(page.displayValue(),plugin.t("agentSettings.onVersion",{version:"2.3.2"}));
      } else {
        assert.equal(page.displayValue(),plugin.t("agentSettings.notFound"));
        assert.equal(page.status(),"warning");
      }
      row.cleanup();
    }
  });
}

test("the default launch preview works with blank arguments and no catalog server", async () => {
  const {plugin,root}=context();
  plugin.t=(key,vars)=>translate("en",key,vars);
  plugin.agentScriptPath=()=>path.join(ROOT,"obsidian-plugin/scripts/agent-resume-terminal.zsh");
  plugin.findPython=async()=>({path:process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3"});
  const command=path.join(root,"claude-stub");
  const vault=path.join(root,"fixture vault");
  fs.mkdirSync(vault);
  fs.writeFileSync(command,"#!/bin/sh\nexit 99\n",{mode:0o700});
  for (const args of [""," \t "]) {
    const result=await previewAgentLaunch(plugin,"claude",args,{launch:{command}},vault);
    assert.equal(result.error,undefined);
    assert.deepEqual(result.parts.map(part=>part.atlas),[false,false,true,true,true,true]);
    const line=result.parts.map(part=>part.text).join("");
    assert.ok(line.startsWith(`cd '${vault}' && ${command} `),line);
    assert.match(line,/--session-id '<session-id>'$/);
  }
});

test("all shipped previews use the launcher and keep values out of the result", async () => {
  const {plugin,root}=context();
  plugin.t=(key,vars)=>translate("en",key,vars);
  const script=path.join(ROOT,"obsidian-plugin/scripts/agent-resume-terminal.zsh");
  const runtime=path.join(root,"runtime");
  fs.mkdirSync(runtime);
  fs.symlinkSync(path.join(ROOT,"atlas"),path.join(runtime,"atlas"));
  fs.symlinkSync(path.dirname(script),path.join(runtime,"scripts"));
  const bin=path.join(root,"wrapper");
  fs.writeFileSync(bin,"#!/bin/sh\ncase \"$1\" in --help) echo --no-daemon;; *) exit 99;; esac\n",{mode:0o700});
  plugin.agentScriptPath=()=>path.join(runtime,"scripts",path.basename(script));
  plugin.serverPython=process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3";
  plugin.settings.agentSettings={claude:{env:[{name:"TOKEN",value:"value-must-never-appear"}]}};
  const command=async kind=>previewAgentLaunch(plugin,kind,"--model 'fixture model'",
    {launch:{command:bin, execInterpreter:kind==="opencode" ? "/fixture/node" : undefined}},root);
  for (const kind of ["claude","codex","opencode","antigravity"]) {
    const result=await command(kind);
    assert.equal(result.error,undefined);
    assert.ok(result.parts.length>=4);
    const prefix=kind==="opencode" ? 3 : 2;
    assert.ok(result.parts.slice(0,prefix).every(part=>!part.atlas), kind+" working folder, interpreter and program");
    assert.deepEqual(result.parts.slice(prefix).filter(part=>!part.atlas).map(part=>part.text),[" --model"," 'fixture model'"]);
    assert.doesNotMatch(JSON.stringify(result),/value-must-never-appear/);
    const line=result.parts.map(part=>part.text).join("");
    const display = result.parts.map(part => part.display ?? part.text).join("");
    if(kind==="claude") {
      assert.match(line,/--settings .*SessionStart.*--session-id '<session-id>'/);
      assert.match(display,/--model 'fixture model' --settings <Atlas session hooks> --session-id/);
      assert.doesNotMatch(display, /SessionStart|agent-session-hook\.zsh/);
      assert.ok(result.parts.find(part => part.display?.includes("Atlas session hooks"))?.atlas);
    } else {
      assert.equal(display, line);
    }
    if(kind==="codex") assert.match(line,/--no-daemon --model/);
    if(kind==="opencode") {
      assert.match(line,/wrapper .* --model/);
      assert.equal(result.parts[prefix].atlas,true);
      assert.equal(result.parts[prefix].projectFolder,true);
    }
  }
  assert.deepEqual(await previewAgentLaunch(plugin,"codex","-c mcp_servers.agent-mail.enabled=false"),{
    invalid:true,error:"Reserved or invalid extra launch option: -c",
  });
  assert.deepEqual(await previewAgentLaunch(plugin,"claude","--resume"),{
    invalid:true,error:"Reserved or invalid extra launch option: --resume",
  });
  assert.deepEqual(await previewAgentLaunch(plugin,"claude","positional"),{
    invalid:true,error:"Reserved or invalid extra launch option: positional",
  });
  assert.deepEqual(await previewAgentLaunch(plugin,"claude","--model 'unfinished"),{
    invalid:true,error:"Invalid quoting in extra launch arguments.",
  });
  assert.ok(!fs.existsSync(path.join(root,"resume.tsv")));
});

test("the preview collapses labelled Atlas words from any adapter and preserves user JSON", async () => {
  const {plugin,root}=context();
  plugin.t=(key,vars)=>translate("en",key,vars);
  const script=path.join(root,"preview-stub.zsh");
  plugin.agentScriptPath=()=>script;
  plugin.serverPython="/usr/bin/python3";
  fs.writeFileSync(script,`print -rN -- 1 2 '' fixture '' --extra agentSettings.sessionHooks '{"user":true}' '' --hook-data agentSettings.sessionHooks '{"atlas":true}' '' '--mail={"atlas":true}'\n`);
  const result=await previewAgentLaunch(plugin,"codex",`--extra '{"user":true}'`,null,root);
  assert.equal(result.error,undefined);
  const display=result.parts.map(part=>part.display ?? part.text).join("");
  assert.match(display,/fixture --extra '\{"user":true\}' --hook-data <Atlas session hooks> --mail=<Atlas configuration>$/);
  assert.match(result.parts.map(part=>part.text).join(""),/--hook-data '\{"atlas":true\}' '--mail=\{"atlas":true\}'$/);
  assert.deepEqual(result.parts.slice(2).filter(part=>!part.atlas).map(part=>part.text),[" --extra",` '{"user":true}'`]);
});

test("the collapsed preview shades the compact hooks and Copy and expand use the full command", async () => {
  const copies = [];
  const view = { navigator: { clipboard: { writeText: value => copies.push(value) } } };
  const {tab} = context({ view });
  const command = 'cd /fixture && claude --model user --settings \'{"hooks":{}}\'';
  tab.previewAgentSettings = async () => ({
    parts: [
      { text: "cd /fixture && claude", atlas: true },
      { text: " --model user", atlas: false },
      { text: " --settings", atlas: true },
      { text: ' \'{"hooks":{}}\'', display: " <Atlas session hooks>", atlas: true },
    ],
  });
  const status = controls(definitionFor(tab, "agentSettings.status", "claude"));
  const preview = controls(definitionFor(tab, "agentSettings.preview", "claude"));
  await settled();
  const [code, details] = tab.containerEl.children.at(-1).children[1].children;
  assert.equal(code.children.map(span => span.textContent).join(""),
    "cd /fixture && claude --model user --settings <Atlas session hooks>");
  assert.equal(code.children.at(-1).className, "session-atlas-command-owned");
  assert.equal(code.children[1].className, "");
  assert.equal(details.hidden, false);
  assert.equal(details.children[2].textContent, command);
  preview.buttons[0].click();
  assert.deepEqual(copies, [command]);
  status.cleanup();
  preview.cleanup();
});
