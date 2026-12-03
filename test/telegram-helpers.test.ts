import assert from "node:assert/strict";
import { describe, it } from "node:test";
import bigInt from "big-integer";
import { Api } from "telegram/tl/index.js";
import type { ChatSummary } from "../src/protocol.js";
import {
  classifyEntityType,
  filterChats,
  formatEntityTitle,
  inferDownloadFileName,
  mapParseMode,
  mapSearchFilter,
  sanitizeFileName,
  summarizeMedia,
  truncatePreview,
} from "../src/telegram-service.js";

describe("telegram helpers", () => {
  it("sanitizes filenames against traversal and illegal characters", () => {
    assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
    assert.equal(sanitizeFileName('a:b*c?d"e<f>g|h.txt'), "a_b_c_d_e_f_g_h.txt");
    assert.equal(sanitizeFileName("..."), "download.bin");
  });

  it("infers download filename from filename, mime type, or media type", () => {
    assert.equal(
      inferDownloadFileName("-1001", 55, {
        type: "document",
        fileName: "invoice.pdf",
        mimeType: "application/pdf",
        size: 100,
        downloadable: true,
      }),
      "invoice.pdf",
    );
    assert.equal(
      inferDownloadFileName("-1001", 55, {
        type: "photo",
        fileName: null,
        mimeType: "image/jpeg",
        size: 100,
        downloadable: true,
      }),
      "tg_-1001_55.jpg",
    );
    assert.equal(
      inferDownloadFileName("123", 7, {
        type: "voice",
        fileName: null,
        mimeType: null,
        size: 50,
        downloadable: true,
      }),
      "tg_123_7.ogg",
    );
  });

  it("summarizes GramJS media variants", () => {
    assert.equal(summarizeMedia(undefined), null);
    assert.equal(summarizeMedia(new Api.MessageMediaEmpty()), null);

    const doc = new Api.Document({
      id: bigInt(1),
      accessHash: bigInt(2),
      fileReference: Buffer.alloc(0),
      date: 0,
      mimeType: "application/pdf",
      size: bigInt(4096),
      dcId: 2,
      attributes: [new Api.DocumentAttributeFilename({ fileName: "spec.pdf" })],
    });
    const docSummary = summarizeMedia(new Api.MessageMediaDocument({ document: doc }));
    assert.deepEqual(docSummary, {
      type: "document",
      fileName: "spec.pdf",
      mimeType: "application/pdf",
      size: 4096,
      downloadable: true,
    });

    const poll = summarizeMedia(
      new Api.MessageMediaPoll({
        poll: new Api.Poll({
          id: bigInt(1),
          question: new Api.TextWithEntities({ text: "Q?", entities: [] }),
          answers: [],
        }),
        results: new Api.PollResults({}),
      }),
    );
    assert.equal(poll?.type, "poll");
    assert.equal(poll?.downloadable, false);
  });

  it("classifies entities and formats titles", () => {
    const user = new Api.User({
      id: bigInt(1),
      firstName: "Jane",
      lastName: "Doe",
      username: "janedoe",
    });
    const bot = new Api.User({ id: bigInt(2), firstName: "HelperBot", bot: true });
    const channel = new Api.Channel({
      id: bigInt(3),
      title: "News",
      photo: new Api.ChatPhotoEmpty(),
      date: 0,
      megagroup: false,
    });
    const supergroup = new Api.Channel({
      id: bigInt(4),
      title: "Engineering",
      photo: new Api.ChatPhotoEmpty(),
      date: 0,
      megagroup: true,
    });

    assert.equal(classifyEntityType(user), "user");
    assert.equal(formatEntityTitle(user), "Jane Doe");
    assert.equal(classifyEntityType(bot), "bot");
    assert.equal(classifyEntityType(channel), "channel");
    assert.equal(classifyEntityType(supergroup), "supergroup");
  });

  it("filters chats by type, unread, and query", () => {
    const chats: ChatSummary[] = [
      {
        id: "1",
        title: "Alice",
        type: "user",
        username: "alice",
        unreadCount: 2,
        pinned: false,
        archived: false,
        lastMessageId: 10,
        lastMessageDate: null,
        lastMessageText: null,
      },
      {
        id: "-1002",
        title: "DevOps Team",
        type: "supergroup",
        username: "devops",
        unreadCount: 0,
        pinned: true,
        archived: false,
        lastMessageId: 20,
        lastMessageDate: null,
        lastMessageText: null,
      },
      {
        id: "-1003",
        title: "Announcements",
        type: "channel",
        username: null,
        unreadCount: 5,
        pinned: false,
        archived: false,
        lastMessageId: 30,
        lastMessageDate: null,
        lastMessageText: null,
      },
    ];

    assert.equal(filterChats(chats, { type: "group" }).length, 1);
    assert.equal(filterChats(chats, { unread: true }).length, 2);
    assert.equal(filterChats(chats, { query: "ops" })[0]?.id, "-1002");
  });

  it("maps parse modes, search filters, and truncates previews", () => {
    assert.equal(mapParseMode("text"), undefined);
    assert.equal(mapParseMode("md"), "markdown");
    assert.equal(mapParseMode("html"), "html");
    assert.ok(mapSearchFilter("photo") instanceof Api.InputMessagesFilterPhotos);
    assert.equal(mapSearchFilter(undefined), undefined);
    assert.equal(truncatePreview("  hello\nworld  ", 20), "hello world");
    assert.equal(truncatePreview("abcdefghij", 6), "abcde…");
  });
});
