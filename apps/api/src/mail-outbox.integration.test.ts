import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import { simpleParser } from "mailparser";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { mailHeaders, smtpEndpoint, type Transport } from "./mail-outbox.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { accessDigest } from "./mcp-oauth.js";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import pg from "pg";
import { chromium } from "playwright-core";
import { migrate } from "./database.js";
import { driveRouter } from "./drive.js";
import { objectStorage } from "./object-storage.js";

test(
  "Mail outbox: user-only approval, reply, forward, version checks and no repeated send",
  { timeout: 60000 },
  async (t) => {
    const connectionString = process.env.DATABASE_URL!;
    for (const value of [connectionString, process.env.S3_ENDPOINT!])
      assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname));
    const schema = "outbox_" + randomUUID().replaceAll("-", "");
    const admin = new pg.Pool({ connectionString });
    await admin.query("CREATE SCHEMA " + schema);
    const db = new pg.Pool({
      connectionString,
      options: "-c search_path=" + schema,
    });
    t.after(async () => {
      await db.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    });
    await migrate(db);
    await migrate(db);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CIBO_STORAGE_BINDING_MODE: "managed",
      CIBO_STORAGE_MASTER_KEY: "c".repeat(64),
      CIBO_GITLAB_ORIGINS: "https://gitlab.example.test",
      CIBO_GOOGLE_DRIVE_CLIENT_SECRET: "fixture-secret",
    };
    const storage = objectStorage(env, db);
    t.after(() => storage.closeStorage());
    const app = express(),
      server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    env.CIBO_BIZBEE_SMTP_HOST = "smtp.example.test";
    assert.equal(smtpEndpoint("bizbee", {}), undefined);
    let originalReads = 0;
    storage.s3.middlewareStack.add(
      (next, ctx) => async (args) => {
        if (ctx.commandName === "GetObjectCommand") originalReads++;
        return next(args);
      },
      { step: "initialize", name: "countReads" },
    );
    const deliveries: Buffer[] = [];
    const mockTransport: Transport = async (config, payload) => {
      assert.equal(config.requireTLS, true);
      assert.equal(
        config.host,
        payload.mail.from.endsWith("@naver.com")
          ? "smtp.naver.com"
          : "smtp.example.test",
      );
      const fixture = createTransport({
        streamTransport: true,
        buffer: true,
        keepBcc: false,
      });
      const response = await fixture.sendMail({
        ...mailHeaders(payload.mail),
        messageId: payload.messageId,
        attachments: payload.attachments,
      });
      if (payload.mail.bcc.length)
        assert.ok(response.envelope.to.includes("bcc@example.test"));
      deliveries.push(response.message as Buffer);
      if (payload.mail.subject === "lost") throw Error("no acknowledgement");
      if (payload.mail.subject === "partial")
        return {
          accepted: ["one@example.test"],
          rejected: ["two@example.test"],
        };
      return { accepted: payload.mail.to, rejected: [] };
    };
    t.mock.method(ImapFlow.prototype, "connect", async () => {});
    t.mock.method(ImapFlow.prototype, "close", () => {});
    t.mock.method(
      ImapFlow.prototype,
      "getMailboxLock",
      async function (
        this: ImapFlow,
        _folder: string,
        options: { readOnly: boolean },
      ) {
        assert.ok(options.readOnly);
        Object.assign(this, { mailbox: { uidValidity: 11n } });
        return { release() {} };
      },
    );
    t.mock.method(ImapFlow.prototype, "fetchOne", async () => ({
      size: 200,
      source: Buffer.from("Content-Type: text/plain\r\n\r\nOriginal text"),
      envelope: {
        messageId: "<fixture@example.test>",
        subject: "Report",
        from: [{ address: "other@example.test" }],
        replyTo: [{ address: "reply@example.test" }],
        to: [
          { address: "owner@example.test" },
          { address: "team@example.test" },
        ],
        cc: [
          { address: "TEAM@example.test" },
          { address: "boss@example.test" },
        ],
      },
    }));
    app.use(
      "/api",
      driveRouter({
        ...storage,
        db,
        origin,
        serverEnv: env,
        clientId: "test",
        masterSubject: "owner",
        mailTransport: mockTransport,
        verify: async (subject) => ({
          subject,
          email: subject + "@example.test",
        }),
      }),
    );
    app.use(express.static("apps/web/out"));
    const browser = await chromium.launch({ channel: "chrome" });
    t.after(() => browser.close());
    const owner = await browser.newContext({locale:'ko-KR'}),
      other = await browser.newContext({locale:'ko-KR'});
    const headers = { Origin: origin };
    for (const [context, subject] of [
      [owner, "owner"],
      [other, "other"],
    ] as const) {
      assert.equal(
        (
          await context.request.post(origin + "/api/login", {
            headers,
            data: { credential: subject },
          })
        ).status(),
        204,
      );
    }
    await db.query(
      "UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='other'",
    );
    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'admin' FROM user_acnt WHERE oidc_subject='owner' ON CONFLICT DO NOTHING",
    );

    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'editor' FROM user_acnt WHERE oidc_subject='other' ON CONFLICT DO NOTHING",
    );
    for (const c of [owner, other])
      await c.request.post(origin + "/api/teams/active", {
        headers,
        data: { spaceId: 1 },
      });
    const api = origin + "/api/";
    const post = (path: string, data: object) =>
      owner.request.post(api + path, { headers, data });
    const token = (
      await (
        await post("mcp-tokens", {
          name: "outbox-test",
          approveOriginals: false,
        })
      ).json()
    ).token;
    const client = new Client({ name: "mail-test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(api + "mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }),
    );
    t.after(() => client.close());
    const call = (args: object) =>
      client.callTool({ name: "prepare_mail_draft", arguments: args });
    const root = (
      await db.query(
        "select artcl_idntfr from doc_artcl where up_artcl_idntfr is null limit 1",
      )
    ).rows[0].artcl_idntfr;
    const upload = await owner.request.post(
      api + "files?parent=" + root + "&name=report.txt",
      {
        headers: { ...headers, "Content-Type": "application/octet-stream" },
        data: Buffer.from("attachment test"),
      },
    );
    assert.equal(upload.status(), 201);
    const id = (await upload.json()).id;
    const key = (
      await db.query(
        "select s3_objt_key from doc_artcl where artcl_idntfr=$1",
        [id],
      )
    ).rows[0].s3_objt_key;
    t.after(async () => {
      await storage.s3.send(
        new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
      );
    });
    const extra = await owner.request.post(
      api + "files?parent=" + root + "&name=updated.txt",
      {
        headers: { ...headers, "Content-Type": "application/octet-stream" },
        data: Buffer.from("updated attachment"),
      },
    );
    assert.equal(extra.status(), 201);
    const extraId = (await extra.json()).id;
    const extraKey = (
      await db.query(
        "select s3_objt_key from doc_artcl where artcl_idntfr=$1",
        [extraId],
      )
    ).rows[0].s3_objt_key;
    t.after(async () => {
      await storage.s3.send(
        new DeleteObjectCommand({ Bucket: storage.bucket, Key: extraKey }),
      );
    });
    const page = await owner.newPage();
    const shot = async (name: string) => {
      if (process.env.MODEL_SHOTS)
        await page.screenshot({
          path: process.env.MODEL_SHOTS + "/" + name + ".png",
        });
    };
    const clientErrors: string[] = [];
    page.on("pageerror", (e) => clientErrors.push(e.name));
    page.setDefaultTimeout(6000);
    await page.route("https://**", (r) => r.abort());
    const newMail = {
      mode: "new",
      to: ["one@example.test"],
      subject: "Proposal",
      body: "Fixture body",
      fileIds: [id],
    };
    const source = { folder: "INBOX", uid: 7, uidValidity: "11" };
    for (const provider of ["bizbee", "naver"]) {
      const address =
        provider === "naver" ? "owner@naver.com" : "owner@example.test";
      const connectionId = (
        await (
          await post("personal-mail", {
            provider,
            address,
            password: "fixture-only",
          })
        ).json()
      ).id;
      const patch = (suffix: string, enabled: boolean) =>
        owner.request.patch(api + "personal-mail/" + connectionId + suffix, {
          headers,
          data: { enabled },
        });
      const args = { ...newMail, connectionId };
      assert.equal((await call(args)).isError, true);
      assert.equal((await patch("", true)).status(), 200);
      assert.equal((await patch("/drive-attachments", true)).status(), 403);
      assert.equal((await patch("/send", true)).status(), 200);
      const initialReads = originalReads;
      assert.equal((await call(args)).isError, true);
      assert.ok(!(await call({ ...args, fileIds: [] })).isError);
      assert.equal(
        (
          await other.request.patch(
            api + "personal-mail/" + connectionId + "/drive-attachments",
            { headers, data: { enabled: true } },
          )
        ).status(),
        403,
      );
      {
        await page.goto(origin);
        await page
          .locator("#desktop-sidebar")
          .getByRole("button", { name: "플러그인", exact: true })
          .click();
        await page
          .getByRole("button", { name: "내 연결", exact: true })
          .click();
        await page
          .getByRole("button", { name: provider==="naver" ? /^네이버 메일 .* 설정$/ : /^비즈비 메일 .* 설정$/ })
          .click();
        const composeButton=page.locator('.mail-compose-action');
        await composeButton.waitFor();
        const separation=await composeButton.evaluate(el=>el.getBoundingClientRect().top-el.previousElementSibling!.getBoundingClientRect().bottom);
        assert.ok(separation>=15,provider+' compose gap: '+separation);
        if(process.env.CIBO_MEMBER_SHOTS) await page.locator('.plugin-settings-section').filter({has:composeButton}).screenshot({path:process.env.CIBO_MEMBER_SHOTS+'/'+provider+'.png'});
        const chatGrant = page.getByRole("switch", {
          name: "채팅에서 승인 후 바로 발송",
        });
        assert.equal(await chatGrant.isChecked(), false);
        assert.equal(await chatGrant.isEnabled(), false);
        const grant = page.getByRole("switch", {
          name: "AI Agent 팀 파일 첨부 요청 허용",
        });
        assert.equal(await grant.isChecked(), false);
        await grant.click();
        await grant.and(page.locator(":enabled:checked")).waitFor();
        assert.equal(
          await page
            .getByRole("switch", { name: "첨부파일 읽기 허용", exact: true })
            .isChecked(),
          false,
        );
        if (process.env.MODEL_SHOTS)
          await page.screenshot({
            path: process.env.MODEL_SHOTS + "/attachment-setting.png",
          });
      }
      const accounts = (
        await client.callTool({ name: "list_mail_accounts", arguments: {} })
      ).structuredContent as any;
      assert.ok(
        accounts.connections.find((c: any) => c.id === connectionId)
          .driveAttachmentEnabled,
      );
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.ok(
        !names.includes("prepare_file_download") &&
          !names.includes("get_original_file"),
      );
      await db.query(
        "INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete) VALUES ($1,1,'blocked',false,false,false)",
        [root],
      );
      assert.equal((await call(args)).isError, true);
      await db.query("DELETE FROM ai_folder_policy WHERE folder_id=$1", [root]);
      assert.ok(
        (await call({ ...args, subject: "Title\r\nBcc: a@example.test" }))
          .isError,
      );
      const before = deliveries.length;
      const proposal = await call(args);
      assert.ok(!proposal.isError, JSON.stringify(proposal.structuredContent));
      const draft = proposal.structuredContent as any;
      assert.equal(draft.nonce, undefined);
      assert.ok(!JSON.stringify(draft).includes("attachment test"));
      assert.ok(!JSON.stringify(draft).includes(key));
      const url = "mail-drafts/" + draft.id;
      assert.equal((await other.request.get(api + url)).status(), 404);
      assert.equal(
        (await post(url, { action: "send", confirm: true })).status(),
        404,
      );
      const inspect = async (id: string) =>
        (await owner.request.get(api + "mail-drafts/" + id)).json();
      const first = await inspect(draft.id);
      const badEdit = {
        nonce: first.nonce,
        to: ["two@example.test"],
        cc: [],
        bcc: [],
        subject: "test",
        body: "test",
        fileIds: [],
      };
      assert.equal(
        (
          await other.request.patch(api + url, { headers, data: badEdit })
        ).status(),
        404,
      );
      assert.equal(
        (
          await owner.request.patch(api + url, {
            headers,
            data: { ...badEdit, from: "fake@example.test" },
          })
        ).status(),
        400,
      );
      assert.equal(
        (
          await owner.request.patch(api + url, {
            headers,
            data: { ...badEdit, fileIds: [randomUUID()] },
          })
        ).status(),
        409,
      );
      await page.goto(draft.approvalUrl);
      await page.getByText("Fixture body", { exact: true }).waitFor();
      const submit = page.getByRole("button", { name: "승인하고 발송" });
      assert.ok(await submit.isDisabled());
      assert.equal(deliveries.length, before);
      assert.equal(originalReads, initialReads);
      await page.getByRole("checkbox", { name: /수신자와 본문/ }).check();
      if (process.env.MODEL_SHOTS)
        await page.screenshot({
          path: process.env.MODEL_SHOTS + "/mail-" + provider + ".png",
        });
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      await button("수정하기").click();
      const edit = page.getByRole("dialog", { name: "메일 초안 수정" });
      await edit.getByLabel("제목").fill("변경 취소 시험");
      await button("수정 취소").click();
      await page.getByText("Proposal", { exact: true }).waitFor();
      assert.ok(await submit.isDisabled());
      await button("수정하기").click();
      await edit
        .getByLabel("받는 사람", { exact: true })
        .fill("new@example.test");
      await edit.getByLabel("참조", { exact: true }).fill("cc@example.test");
      await edit
        .getByLabel("숨은 참조", { exact: true })
        .fill("bcc@example.test");
      await edit.getByLabel("제목").fill("제안서 수정본 검토 요청");
      await edit.getByLabel("본문").fill(`안녕하세요.

요청하신 수정본을 첨부합니다. 검토 후 회신 부탁드립니다.`);
      await button("report.txt 첨부 해제").click();
      await edit.locator("summary").click();
      await edit.locator(".mail-drive-picker button").first().click();
      await edit.getByRole("checkbox", { name: /updated.txt/ }).check();
      await edit.locator("summary").click();
      await edit.locator("fieldset").evaluate((el) => (el.scrollTop = 0));
      await shot("editing");
      await page.setViewportSize({ width: 390, height: 820 });
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      assert.ok(
        await button("저장 후 검토").evaluate(
          (el) => el.getBoundingClientRect().bottom <= innerHeight,
        ),
      );
      await shot("mobile");
      assert.ok(
        await edit.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      await page.setViewportSize({ width: 1280, height: 720 });
      await button("저장 후 검토").click();
      await page.getByText("수정됨", { exact: true }).waitFor();
      assert.equal(originalReads, initialReads);
      assert.ok(await submit.isDisabled());
      const updated = await inspect(draft.id);
      assert.notEqual(first.nonce, updated.nonce);
      assert.equal(first.expiresAt, updated.expiresAt);
      assert.deepEqual(
        updated.files.map((f: any) => f.id),
        [extraId],
      );
      assert.deepEqual(updated.mail.bcc, ["bcc@example.test"]);
      assert.deepEqual(updated.mail.cc, ["cc@example.test"]);
      assert.deepEqual(updated.mail.to, ["new@example.test"]);
      assert.equal(
        (
          await owner.request.patch(api + url, { headers, data: badEdit })
        ).status(),
        409,
      );
      assert.equal(
        (
          await post(url, { action: "send", confirm: true, nonce: first.nonce })
        ).status(),
        404,
      );
      assert.equal(deliveries.length, before);
      await page.reload();
      await page
        .getByText("제안서 수정본 검토 요청", { exact: true })
        .waitFor();
      await shot("edited-review");
      await page.getByRole("checkbox", { name: /수신자와 본문/ }).check();
      await submit.click();
      await page.getByText(/발신 서버가 메일을 접수/).waitFor();
      const approval = { action: "send", nonce: updated.nonce, confirm: true };
      assert.equal(
        (await (await post(url, approval)).json()).state,
        "accepted",
      );
      assert.equal(deliveries.length, before + 1);
      assert.equal(originalReads, initialReads + 1);
      const parsed = await simpleParser(deliveries.at(-1)!);
      assert.equal(parsed.from?.value[0].address, address);
      assert.equal(
        parsed.attachments[0].content.toString(),
        "updated attachment",
      );
      assert.equal(parsed.subject, "제안서 수정본 검토 요청");
      assert.match(parsed.text!, /회신 부탁드립니다/);
      assert.equal(parsed.attachments.length, 1);
      assert.equal(parsed.bcc, undefined);
      const status = await client.callTool({
        name: "get_mail_draft_status",
        arguments: { id: draft.id },
      });
      assert.equal(status.structuredContent?.state, "accepted");
      if (provider === "naver") continue;
      const prepare = async (data: object) => {
        const result = await call({ connectionId, body: "Comment", ...data });
        assert.ok(!result.isError, JSON.stringify(result.structuredContent));
        return inspect(String(result.structuredContent?.id));
      };
      const decide = (d: any, action = "send") =>
        post("mail-drafts/" + d.id, { ...approval, action, nonce: d.nonce });
      const revoked = await prepare(newMail);
      const readsBefore = originalReads;
      await patch("/drive-attachments", false);
      assert.equal(
        (await owner.request.get(api + "mail-drafts/" + revoked.id)).status(),
        403,
      );
      await patch("/drive-attachments", true);
      assert.equal((await decide(revoked)).status(), 409);
      assert.equal(originalReads, readsBefore);
      const reply = await prepare({ mode: "reply", source });
      assert.deepEqual(reply.mail.to, ["reply@example.test"]);
      assert.deepEqual(reply.mail.cc, []);
      assert.equal(reply.mail.inReplyTo, "<fixture@example.test>");
      const editReply = await owner.request.patch(
        api + "mail-drafts/" + reply.id,
        {
          headers,
          data: { ...badEdit, nonce: reply.nonce, subject: "RE: revised" },
        },
      );
      assert.ok(editReply.ok());
      const editedReply = await editReply.json();
      assert.equal(editedReply.mode, "reply");
      assert.equal(editedReply.mail.inReplyTo, reply.mail.inReplyTo);
      assert.equal(editedReply.mail.subject, "RE: revised");
      await decide(editedReply, "reject");
      await decide(reply);
      const all = await prepare({ mode: "replyAll", source });
      assert.deepEqual(all.mail.cc, ["team@example.test", "boss@example.test"]);
      const forward = await prepare({
        mode: "forward",
        source,
        to: ["to@example.test"],
      });
      assert.match(forward.mail.text, /Original text/);
      assert.equal(forward.mail.inReplyTo, undefined);
      const stale = await prepare(newMail);
      await db.query(
        "UPDATE doc_artcl SET cn_ver_no=cn_ver_no+1 WHERE artcl_idntfr=$1",
        [id],
      );
      assert.equal((await decide(stale)).status(), 409);
      assert.equal(deliveries.length, before + 1);
      const lost = await prepare({ ...newMail, subject: "lost" });
      await Promise.all([decide(lost), decide(lost)]);
      assert.equal((await inspect(lost.id)).state, "unknown");
      assert.equal(deliveries.length, before + 2);
      const partial = await prepare({
        ...newMail,
        subject: "partial",
        cc: ["two@example.test"],
      });
      assert.equal((await (await decide(partial)).json()).state, "partial");
      await patch("/send", false);
      await patch("/send", true);
      assert.equal((await decide(forward)).status(), 409);
      assert.equal((await call(args)).isError, true);
      assert.equal(deliveries.length, before + 3);
    }
    const chatToken = 'cibo_oauth_' + randomBytes(32).toString('base64url');
    const {rows:[{id:chatTokenId}]}=await db.query(
      "INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,oauth_clnt_id,oauth_rsrc_url) SELECT acnt_idntfr,1,'chat-send-fixture',$1,'cibo-chatgpt',$2 FROM user_acnt WHERE oidc_subject='owner' RETURNING tkn_idntfr AS id",
      [accessDigest(chatToken, origin),origin+'/api/mcp'],
    );
    const chat = new Client({name:'chat-approval-fixture',version:'1'});
    await chat.connect(new StreamableHTTPClientTransport(new URL(api+'mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+chatToken}},
    }));
    t.after(()=>chat.close());
    const connectionId=(await db.query("SELECT id FROM personal_mail_connection WHERE provider='bizbee'")).rows[0].id;
    const setChat=(enabled:boolean)=>owner.request.patch(api+'personal-mail/'+connectionId+'/chat-send',{headers,data:{tokenId:enabled?chatTokenId:null}});
    const chatPrepare=async()=> {
      const r=await chat.callTool({name:'prepare_mail_draft',arguments:{...newMail,connectionId,fileIds:[],subject:'Chat approval fixture'}});
      assert.notEqual(r.isError,true);
      return r.structuredContent as {id:string;chatApprovalId?:string;from:string;body:string};
    };
    const chatSend=(draft:{id:string;chatApprovalId?:string})=>chat.callTool({name:'send_approved_mail',arguments:{id:draft.id,chatApprovalId:draft.chatApprovalId??'0'.repeat(64)}});
    assert.equal((await chatPrepare()).chatApprovalId,undefined);
    const badGrant=await owner.request.patch(api+'personal-mail/'+connectionId+'/chat-send',{headers,data:{tokenId:randomUUID()}});
    assert.equal(badGrant.status(),403);
    assert.equal((await setChat(true)).status(),200);
    const otherPrepared=await call({...newMail,connectionId,fileIds:[]});
    assert.equal(otherPrepared.structuredContent?.chatApprovalId,undefined);
    const secondToken='cibo_oauth_'+randomBytes(32).toString('base64url');
    await db.query("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,oauth_clnt_id,oauth_rsrc_url) SELECT acnt_idntfr,1,'unselected-chat',$1,'cibo-chatgpt',$2 FROM user_acnt WHERE oidc_subject='owner'",
      [accessDigest(secondToken,origin),origin+'/api/mcp']);
    const secondChat=new Client({name:'unselected-chat',version:'1'});
    await secondChat.connect(new StreamableHTTPClientTransport(new URL(api+'mcp'),{requestInit:{headers:{Authorization:'Bearer '+secondToken}}}));
    t.after(()=>secondChat.close());
    const unselected=await secondChat.callTool({name:'prepare_mail_draft',arguments:{...newMail,connectionId,fileIds:[]}});
    assert.notEqual(unselected.isError,true);
    assert.equal(unselected.structuredContent?.chatApprovalId,undefined);

    const direct=await chatPrepare();
    assert.ok(direct.chatApprovalId);
    assert.equal(direct.from,'owner@example.test');
    assert.equal(direct.body,newMail.body);
    const beforeDirect=deliveries.length;
    const wrong=await chatSend({...direct,chatApprovalId:'0'.repeat(64)});
    assert.equal(wrong.isError,true);
    const crossToken=await client.callTool({name:'send_approved_mail',arguments:{id:direct.id,chatApprovalId:direct.chatApprovalId}});
    assert.equal(crossToken.isError,true);
    assert.equal(deliveries.length,beforeDirect);
    const sent=await Promise.all([chatSend(direct),chatSend(direct)]);
    assert.ok(sent.some(r=>r.structuredContent?.state==='accepted'));
    assert.equal(deliveries.length,beforeDirect+1);
    assert.equal((await chatSend(direct)).structuredContent?.state,'accepted');
    assert.equal(deliveries.length,beforeDirect+1);
    const editedChat=await chatPrepare();
    const webDraft=await (await owner.request.get(api+"mail-drafts/"+editedChat.id)).json();
    const webEdit=await owner.request.patch(api+"mail-drafts/"+editedChat.id,{
      headers,data:{nonce:webDraft.nonce,to:newMail.to,cc:[],bcc:[],subject:"Updated",body:"Updated body",fileIds:[]},
    });
    assert.ok(webEdit.ok());
    assert.equal((await chatSend(editedChat)).isError,true);
    assert.equal(deliveries.length,beforeDirect+1);
    const revokedChat=await chatPrepare();
    assert.equal((await setChat(false)).status(),200);
    assert.equal((await chatSend(revokedChat)).isError,true);
    assert.equal(deliveries.length,beforeDirect+1);
    assert.equal((await chatPrepare()).chatApprovalId,undefined);
    assert.equal((await setChat(true)).status(),200);
    assert.equal((await owner.request.delete(api+'mcp-tokens/'+chatTokenId,{headers})).status(),204);
    const {rows:[clearedGrant]}=await db.query("SELECT chat_send_token_id FROM personal_mail_connection WHERE id=$1",[connectionId]);
    assert.equal(clearedGrant.chat_send_token_id,null);
    const attempts = deliveries.length;
    await page.goto(origin);
    await page.locator(".drive-overview-open").first().click();
    await page
      .getByRole("checkbox", { name: "report.txt 선택", exact: true })
      .check();
    await page
      .getByRole("button", { name: "메일로 보내기", exact: true })
      .click();
    const form = page.getByRole("dialog", { name: "새 메일 작성" });
    await form
      .getByLabel("보내는 사람")
      .selectOption({ label: "네이버 메일 · owner@naver.com" });
    await form.getByLabel("받는 사람").fill("fixture@example.test");
    await form.getByLabel("제목").fill("파일 첨부 확인");
    await form.getByLabel("본문").fill("팀 자료를 첨부합니다.");
    await form.getByRole("button", { name: "발송 전 확인" }).click();
    const review = page.getByRole("dialog", { name: "메일 발송 검토" });
    await review
      .getByText(/report.txt/)
      .filter({ visible: true })
      .waitFor();
    await review.getByRole("button", { name: "수정하기" }).click();
    const editing = page.getByRole("dialog", { name: "메일 초안 수정" });
    assert.equal(
      await editing.getByLabel("제목").inputValue(),
      "파일 첨부 확인",
    );
    await editing.getByRole("button", { name: "저장 후 검토" }).click();
    await review.getByRole("button", { name: "요청 취소" }).click();
    await review.getByText("발송 요청을 취소했습니다.").waitFor();
    assert.equal(deliveries.length, attempts);

    // No production IMAP/SMTP. All requests use the test mail server above.
    t.mock.method(ImapFlow.prototype,'search',async()=>[7]);
    t.mock.method(ImapFlow.prototype,'fetchAll',async()=>[{uid:7,envelope:{subject:'Report'}}]);
    const noTeam = await browser.newContext({locale:'ko-KR'});
    t.after(()=>noTeam.close());
    const personalPost=(path:string,data:object)=>noTeam.request.post(api+path,{headers,data});
    assert.equal((await personalPost('login',{credential:'personal-mail-only'})).status(),204);
    await db.query("UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='personal-mail-only'");
    const personalAccount=(await (await personalPost('personal-mail',{
      provider:'bizbee',address:'personal@example.test',password:'fixture-only',
    })).json()).id;
    assert.ok(personalAccount);
    const setPersonal=(path:string,data:object)=>noTeam.request.patch(api+'personal-mail/'+personalAccount+path,{headers,data});
    const verifier=randomBytes(32).toString('base64url');
    const callback='https://chatgpt.com/connector_platform_oauth_redirect';
    const consent=await personalPost('oauth/approve',{
      client_id:'cibo-chatgpt',response_type:'code',redirect_uri:callback,state:randomUUID(),
      scope:'documents:read documents:write documents:edit mail:read mail:draft mail:send',serviceScopes:['mail:read','mail:draft','mail:send'],resource:origin+'/api/mcp',
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',
      approve:true,approvePersonalMail:true,readOnlyTeam:true,spaceId:null,
    });
    assert.equal(consent.status(),200);
    const exchange=await noTeam.request.post(api+'oauth/token',{form:{
      client_id:'cibo-chatgpt',grant_type:'authorization_code',redirect_uri:callback,
      code:new URL((await consent.json()).redirect).searchParams.get('code')!,code_verifier:verifier,
    }});
    assert.equal(exchange.status(),200);
    const {access_token:personalToken,refresh_token:refreshToken29,scope:granted}=await exchange.json();
    assert.equal(granted,'documents:read mail:read mail:draft mail:send');
    const available=await (await noTeam.request.get(api+'personal-mail/chat-send-connections')).json();
    assert.equal(available.length,1);

    let personalClient=new Client({name:'personal-mail',version:'1'});
    await personalClient.connect(new StreamableHTTPClientTransport(new URL(api+'mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+personalToken}},
    }));
    t.after(()=>personalClient.close());
    const runPersonal=(name:string,args:Record<string,unknown>={})=>personalClient.callTool({name,arguments:args});
    const personalStatus=(await runPersonal('connection_status')).structuredContent!;
    assert.equal(personalStatus.context,'personal');
    assert.equal(personalStatus.searchStatus,'not_applicable');
    assert.equal(personalStatus.mailTools,true);
    assert.equal(personalStatus.files,null);
    assert.equal(personalStatus.readyFiles,null);
    assert.equal(personalStatus.gitlabTools,false);
    const readPersonal=(account=personalAccount)=>runPersonal('read_mail',{connectionId:account,...source});
    const preparePersonal=(fileIds:string[]=[])=>runPersonal('prepare_mail_draft',{...newMail,connectionId:personalAccount,fileIds});
    assert.equal((await readPersonal()).isError,true);
    assert.equal((await setPersonal('',{enabled:true})).status(),200);
    assert.equal((await readPersonal(connectionId)).isError,true);
    assert.equal((await client.callTool({name:'read_mail',arguments:{connectionId:personalAccount,...source}})).isError,true);
    assert.equal((await runPersonal('search_mail',{connectionId:personalAccount})).structuredContent?.totalMatches,1);
    assert.match(String((await readPersonal()).structuredContent?.text),/Original text/);
    assert.equal((await preparePersonal()).isError,true);
    assert.equal((await setPersonal('/send',{enabled:true})).status(),200);
    assert.equal((await preparePersonal([id])).isError,true);
    assert.equal((await personalPost('mail-drafts',{...newMail,connectionId:personalAccount,fileIds:[id]})).status(),404);
    const directWeb=await personalPost('mail-drafts',{...newMail,connectionId:personalAccount,fileIds:[]});
    assert.equal(directWeb.status(),201);
    const beforePersonal=deliveries.length;
    const webOnly=(await preparePersonal()).structuredContent!;
    assert.ok(webOnly.approvalUrl);
    assert.equal(webOnly.chatApprovalId,undefined);
    assert.equal((await owner.request.get(api+'mail-drafts/'+webOnly.id)).status(),404);
    const inspected=(await (await noTeam.request.get(api+'mail-drafts/'+webOnly.id)).json());
    assert.ok(inspected.nonce);
    const addTeamFile=await noTeam.request.patch(api+'mail-drafts/'+webOnly.id,{
      headers,data:{nonce:inspected.nonce,body:inspected.mail.text,
        to:inspected.mail.to,cc:[],bcc:[],subject:'No team',fileIds:[id]},
    });
    assert.equal(addTeamFile.status(),404);
    assert.equal((await personalPost('mail-drafts/'+webOnly.id,{action:'send',nonce:inspected.nonce,confirm:true})).status(),200);
    assert.equal(deliveries.length,beforePersonal+1);
    const foreign=(await db.query('SELECT tkn_idntfr AS id FROM mcp_acs_tkn WHERE tkn_sha256=$1',[accessDigest(secondToken,origin)])).rows[0];
    assert.equal((await setPersonal('/chat-send',{tokenId:foreign.id})).status(),403);
    const personalPage=await noTeam.newPage();
    personalPage.setDefaultTimeout(7000);
    const openMail=async()=>{
      await personalPage.goto(origin);
      await personalPage.locator('#desktop-sidebar').getByRole('button',{name:'플러그인',exact:true}).click();
      await personalPage.getByRole('button',{name:'내 연결',exact:true}).click();
      await personalPage.getByRole('button',{name:/^비즈비 메일 .* 설정$/}).click();
    };
    const chatSwitch=personalPage.getByRole('switch',{name:'채팅에서 승인 후 바로 발송'});
    await openMail();
    for(const expected of [true,false,true]){
      assert.equal(await chatSwitch.isChecked(),!expected);
      const saved=personalPage.waitForResponse(r=>r.url().endsWith('/chat-send')&&r.request().method()==='PATCH');
      await chatSwitch.click();
      assert.equal((await saved).status(),200);
      await openMail();
      assert.equal(await chatSwitch.isChecked(),expected);
    }
    await personalPage.close();
    const secondMailbox=(await (await personalPost('personal-mail',{
      provider:'bizbee',address:'second@example.test',password:'fixture-only',
    })).json()).id;
    assert.ok(secondMailbox && secondMailbox!==personalAccount);
    const toggleSecond=(enabled:boolean)=>noTeam.request.patch(api+'personal-mail/'+secondMailbox,{headers,data:{enabled}});
    assert.equal((await toggleSecond(true)).status(),200);
    assert.equal((await preparePersonal()).isError,true);
    const specify=(fromAddress:string,fromProvider='bizbee')=>runPersonal('prepare_mail_draft',{
      ...newMail,connectionId:personalAccount,fileIds:[],fromAddress,fromProvider,
    });
    assert.equal((await specify('second@example.test')).isError,true);
    assert.equal((await specify('personal@example.test','naver')).isError,true);
    const confirmed=(await specify('personal@example.test')).structuredContent!;
    assert.equal(confirmed.from,'personal@example.test');
    assert.equal(confirmed.provider,'bizbee');
    assert.equal((await toggleSecond(false)).status(),200);
    assert.ok(confirmed.chatApprovalId);
    const sendPersonal=(d:Record<string,unknown>)=>runPersonal('send_approved_mail',{id:d.id,chatApprovalId:d.chatApprovalId});
    assert.equal((await sendPersonal({...confirmed,chatApprovalId:'0'.repeat(64)})).isError,true);
    assert.equal(deliveries.length,beforePersonal+1);
    assert.equal((await sendPersonal(confirmed)).structuredContent?.state,'accepted');
    await sendPersonal(confirmed);
    assert.equal(deliveries.length,beforePersonal+2);
    const stale=(await preparePersonal()).structuredContent!;
    const rotated=await noTeam.request.post(api+'oauth/token',{form:{
      client_id:'cibo-chatgpt',grant_type:'refresh_token',refresh_token:refreshToken29,
    }});
    assert.equal(rotated.status(),200);
    await personalClient.close();
    personalClient=new Client({name:'personal-mail',version:'1'});
    await personalClient.connect(new StreamableHTTPClientTransport(new URL(api+'mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+(await rotated.json()).access_token}},
    }));
    const until=Date.parse(String(stale.expiresAt));
    assert.equal(stale.validMinutes,30);
    assert.match(String(stale.expiresAtKst),/ KST$/);
    const realNow=Date.now;
    assert.ok(Math.abs(until-realNow()-1800000)<5000);
    const statusOf=(id:unknown)=>runPersonal('get_mail_draft_status',{id});
    const replace=(id:unknown,body=newMail.body)=>runPersonal('prepare_mail_draft',{
      ...newMail,connectionId:personalAccount,fileIds:[],body,replacesExpiredId:id,
    });
    try {
      Date.now=()=>until-1;
      assert.equal((await statusOf(stale.id)).structuredContent?.state,'pending');
      Date.now=()=>until;
      const expired=(await statusOf(stale.id)).structuredContent!;
      assert.equal(expired.state,'expired');
      assert.equal(expired.canReplace,true);
      assert.equal(expired.body,undefined);
      const blocked=await sendPersonal(stale);
      assert.equal(blocked.isError,true);
      assert.equal((blocked.structuredContent?.error as any).code,'MAIL_DRAFT_EXPIRED');
      assert.match(String(expired.reason),/30분/);
      assert.equal(expired.expiresAtKst,stale.expiresAtKst);
      const foreignStatus=await client.callTool({name:'get_mail_draft_status',arguments:{id:stale.id}});
      assert.equal(foreignStatus.isError,true);
      assert.equal((foreignStatus.structuredContent?.error as any).code,'MAIL_STATUS_UNAVAILABLE');
      assert.equal((await statusOf(confirmed.id)).structuredContent?.state,'accepted');
      assert.equal((await replace(confirmed.id)).isError,true);
      assert.equal((await replace(stale.id,'Different body')).isError,true);
      const attempts=await Promise.all([replace(stale.id),replace(stale.id)]);
      assert.equal(attempts.filter(r=>!r.isError).length,1);
      const fresh=attempts.find(r=>!r.isError)!.structuredContent!;
      assert.notEqual(fresh.id,stale.id);
      assert.notEqual(fresh.chatApprovalId,stale.chatApprovalId);
      assert.equal((await statusOf(stale.id)).structuredContent?.replacementId,fresh.id);
      assert.equal((await sendPersonal({...fresh,chatApprovalId:stale.chatApprovalId})).isError,true);
      assert.equal(deliveries.length,beforePersonal+2);
      assert.equal((await sendPersonal(fresh)).structuredContent?.state,'accepted');
      await sendPersonal(fresh);
      assert.equal(deliveries.length,beforePersonal+3);
      Date.now=()=>until+1800000;
      assert.equal((await statusOf(stale.id)).isError,true);
      assert.equal((await replace(stale.id)).isError,true);
    } finally {
      Date.now=realNow;
    }
    // Re-read the live grant on the same bearer and check both discovery and calls.
    const restrict = async (scopes:string[])=>{
      const result=await db.query('UPDATE mcp_acs_tkn SET service_scopes=$2 WHERE tkn_idntfr=$1',[available[0].id,scopes]);
      assert.equal(result.rowCount,1);
    };
    const beforeNarrowing=(await preparePersonal()).structuredContent!;
    await restrict(['mail:read']);
    assert.ok(!(await readPersonal()).isError);
    assert.equal((await preparePersonal()).isError,true);
    assert.equal((await sendPersonal(beforeNarrowing)).isError,true);
    assert.equal((await personalClient.listTools()).tools.some(t=>t.name==='send_approved_mail'),false);
    assert.equal((await (await noTeam.request.get(api+'personal-mail/chat-send-connections')).json()).length,0);
    await restrict(['mail:read','mail:draft']);
    const draftOnly=(await preparePersonal()).structuredContent!;
    assert.ok(draftOnly.approvalUrl);
    assert.equal(draftOnly.chatApprovalId,undefined);
    assert.equal((await sendPersonal(beforeNarrowing)).isError,true);
    await restrict([]);
    assert.equal((await readPersonal()).isError,true);
    assert.equal((await runPersonal('connection_status')).structuredContent?.mailTools,false);
    assert.equal(deliveries.length,beforePersonal+3);
    await restrict(['mail:read','mail:draft','mail:send']);
    const revokedPersonal=(await preparePersonal()).structuredContent!;
    await setPersonal('/send',{enabled:false});
    assert.equal((await sendPersonal(revokedPersonal)).isError,true);
    assert.equal(deliveries.length,beforePersonal+3);
    assert.ok(!(await readPersonal()).isError);
    // The same account also connects while in a team, then loses membership.
    await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'viewer' FROM user_acnt WHERE oidc_subject='personal-mail-only'");
    const teamToken='cibo_oauth_'+randomBytes(32).toString('base64url');
    await db.query("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,oauth_clnt_id,oauth_rsrc_url,personal_mail_yn) SELECT acnt_idntfr,1,'team-plus-personal',$1,'cibo-chatgpt',$2,true FROM user_acnt WHERE oidc_subject='personal-mail-only'",[accessDigest(teamToken,origin),origin+'/api/mcp']);
    const mixed=new Client({name:'mixed',version:'1'});
    await mixed.connect(new StreamableHTTPClientTransport(new URL(api+'mcp'),{requestInit:{headers:{Authorization:'Bearer '+teamToken}}}));
    t.after(()=>mixed.close());
    const teamTools=(await mixed.listTools()).tools;
    assert.ok(teamTools.some(tool=>tool.name==='search_files'));
    const personalTools=(await personalClient.listTools()).tools;
    const statusSchema=(tools:typeof teamTools)=>tools.find(tool=>tool.name==='connection_status')?.outputSchema;
    assert.ok(statusSchema(teamTools));
    assert.deepEqual(statusSchema(teamTools),statusSchema(personalTools));
    for(const tool of [...teamTools,...personalTools]){
      for(const hint of ['readOnlyHint','destructiveHint','openWorldHint'] as const)
        assert.equal(typeof tool.annotations?.[hint],'boolean',tool.name+' '+hint);
      if(tool.annotations?.readOnlyHint)assert.equal(tool.annotations.destructiveHint,false);
      if(tool.name==='send_approved_mail'){
        assert.equal(tool.annotations?.openWorldHint,true);
        assert.equal(tool.annotations?.destructiveHint,true);
      }
    }
    assert.equal((await mixed.callTool({name:'connection_status',arguments:{}})).structuredContent?.context,'team');
    await db.query("DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr IN (SELECT acnt_idntfr FROM user_acnt WHERE oidc_subject='personal-mail-only')");
    const retained=(await mixed.listTools()).tools.map(t=>t.name);
    assert.ok(!retained.includes('search_files') && !retained.includes('list_gitlab_projects'));
    assert.ok(retained.includes('read_mail'));
    const fallback=(await mixed.callTool({name:'connection_status',arguments:{}})).structuredContent!;
    assert.equal(fallback.context,'personal');
    assert.equal(fallback.gitlabTools,false);
    assert.equal(fallback.mailTools,true);
    const mixedRead=()=>mixed.callTool({name:'read_mail',arguments:{connectionId:personalAccount,...source}});
    assert.match(String((await mixedRead()).structuredContent?.text),/Original text/);
    await setPersonal('',{enabled:false});
    assert.equal((await mixedRead()).isError,true);
    assert.equal((await readPersonal()).isError,true);
    assert.deepEqual((await runPersonal('list_mail_accounts')).structuredContent?.connections,[]);
    assert.deepEqual(clientErrors, []);
  },
);
