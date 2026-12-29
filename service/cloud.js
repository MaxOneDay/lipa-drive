'use strict';
const { TelegramClient, Api, helpers } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { Logger } = require('telegram/extensions');
const { Router, limit } = require('./route');
const QRCode = require('qrcode');

const label = 'Lipa Drive';
const marker = 'lipa.drive/files/v1';
const snapshot = '#LipaDriveCatalogV1';
class Cloud {
  constructor(settings, notify) {
    this.settings = settings;
    this.notify = notify;
    this.router = new Router(settings.network, () => notify());
    this.credentials = { apiId: settings.id, apiHash: settings.hash };
    this.client = new TelegramClient(
      new StringSession(settings.session || ''),
      settings.id,
      settings.hash,
      {
        deviceModel: label,
        systemVersion: 'macOS',
        appVersion: '0.2.0',
        connection: this.router.Connection,
        securityChecks: true,
        connectionRetries: 2,
        autoReconnect: true,
        baseLogger: new Logger('none'),
      },
    );
    this.cancelled = false;
  }
  async start() {
    if (!(await limit(this.client.connect(), 37000)))
      throw Error('Нет ответа от Telegram. Проверьте прокси.');
  }
  async authenticate(kind, phone, prompt) {
    const params = {
      password: () => prompt('password'),
      onError: async (e) => {
        throw e;
      },
    };
    if (kind === 'qr') {
      await this.client.signInUserWithQrCode(this.credentials, {
        ...params,
        qrCode: async ({ token }) => {
          const image = await QRCode.toDataURL('tg://login?token=' + token.toString('base64url'), {
            width: 380,
            margin: 2,
          });
          if (!this.cancelled) prompt('qr', image);
        },
      });
    } else {
      await this.client.signInUser(this.credentials, {
        ...params,
        phoneNumber: phone,
        phoneCode: () => prompt('code'),
        // GramJS can otherwise fall through to automatic sign-up and ToS acceptance.
        firstAndLastNames: async () => {
          throw Error('Войдите с номером существующего аккаунта Telegram.');
        },
      });
    }
  }
  async open() {
    const user = await limit(this.client.getMe(), 20000);
    if (!user?.id) throw Error('Войдите в Telegram заново.');
    this.user = String(user.id);
    this.display = user.firstName || user.username || 'Telegram';
    const { channel, owner } = this.settings;
    if (owner && this.user !== owner) throw Error('Ожидался другой аккаунт Telegram.');
    // Never adopt a private channel by title alone. Reject ambiguous identities.
    let candidate;
    for await (const d of this.client.iterDialogs({})) {
      const entity = d.entity;
      if (
        !(entity instanceof Api.Channel) ||
        !entity.creator ||
        !entity.broadcast ||
        entity.username ||
        entity.usernames?.some((u) => u.active)
      )
        continue;
      if (channel ? String(entity.id) !== channel : entity.title !== label) continue;
      const info = await this.client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
      if (!info.fullChat.about?.includes(marker)) continue;
      if (info.fullChat.participantsCount > 1 || info.fullChat.linkedChatId)
        throw Error(
          'У канала Lipa Drive есть подписчики или связанная группа. Проверьте приватность канала.',
        );
      if (candidate) throw Error('Найдено несколько каналов Lipa Drive. Проверьте их названия.');
      candidate = entity;
      if (channel) break;
    }
    if (!candidate && channel)
      throw Error('Сохранённый канал не найден. Проверьте его доступность и приватность.');
    if (!candidate) {
      const result = await this.client.invoke(
        new Api.channels.CreateChannel({
          title: label,
          broadcast: true,
          about: 'Хранилище Lipa Drive. Для чтения файлов нужны все сообщения. ' + marker,
        }),
      );
      candidate = result.chats.find((x) => x instanceof Api.Channel);
    }
    this.peer = candidate;
    this.id = String(candidate.id);
    this.router.persistent = true;
    return { owner: this.user, channel: this.id, session: this.client.session.save() };
  }
  async put(bytes, catalog = false, label, onProgress) {
    // Explicit maxBufferSize keeps GramJS from treating large in-memory blocks as paths.
    const name = catalog ? 'catalog.json' : label?.name || 'block.bin';
    const file = await this.client.uploadFile({
      file: new CustomFile(name, bytes.length, '', bytes),
      workers: 4,
      onProgress,
      maxBufferSize: 32 * 1024 * 1024,
    });
    const result = await this.client.sendFile(this.peer, {
      file,
      caption: catalog ? snapshot : label?.caption || '',
      parseMode: false,
      silent: true,
      forceDocument: true,
      attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
    });
    if (
      !Number.isSafeInteger(result?.id) ||
      result.id <= 0 ||
      Number(result.media?.document?.size) !== bytes.length
    )
      throw Error('Telegram не подтвердил размер документа.');
    return result.id;
  }
  async deleteBlocks(entries) {
    // Always use the channel-scoped RPC, including for a single message.
    if (
      !this.peer ||
      String(this.peer.id) !== this.id ||
      !this.peer.creator ||
      !this.peer.broadcast
    )
      throw Error('Канал Lipa Drive недоступен.');
    const ids = entries.map((b) => b.id);
    const docs = await this.client.getMessages(this.peer, { ids });
    const remove = [];
    for (const entry of entries) {
      const post = docs.find((m) => m?.id === entry.id);
      if (!post || post instanceof Api.MessageEmpty) continue;
      const doc = post.media?.document;
      const file = doc?.attributes?.find(
        (a) => a instanceof Api.DocumentAttributeFilename,
      )?.fileName;
      if (
        String(post.peerId?.channelId) !== this.id ||
        !doc ||
        Number(doc.size) !== entry.size ||
        !file ||
        post.message === snapshot ||
        (entry.named ? !post.message?.startsWith('📄 ') : file !== 'block.bin')
      )
        throw Error('Документ не соответствует каталогу. Удаление остановлено.');
      remove.push(entry.id);
    }
    if (!remove.length) return;
    await this.client.invoke(new Api.channels.DeleteMessages({ channel: this.peer, id: remove }));
    const remaining = await this.client.getMessages(this.peer, { ids: remove });
    if (remaining.some((m) => m && !(m instanceof Api.MessageEmpty)))
      throw Error('Telegram пока не подтвердил удаление.');
  }
  async labelLegacy(labels) {
    // Only change the caption on existing, unsigned legacy documents in our
    // private channel. The attachment, message ID and catalog stay unchanged.
    if (
      !this.peer ||
      String(this.peer.id) !== this.id ||
      !this.peer.creator ||
      !this.peer.broadcast
    )
      throw Error('Канал Lipa Drive недоступен.');
    const info = await this.client.invoke(new Api.channels.GetFullChannel({ channel: this.peer }));
    if (
      !info.fullChat.about?.includes(marker) ||
      info.fullChat.participantsCount > 1 ||
      info.fullChat.linkedChatId
    )
      throw Error('Проверьте приватность канала Lipa Drive.');
    let updated = 0;
    for (let offset = 0; offset < labels.length; offset += 50) {
      const group = labels.slice(offset, offset + 50);
      const messages = await this.client.getMessages(this.peer, { ids: group.map((x) => x.id) });
      for (const { id, caption, size } of group) {
        const msg = messages.find((m) => m?.id === id);
        const doc = msg?.media?.document;
        if (
          !doc ||
          msg.message ||
          String(msg.peerId?.channelId) !== this.id ||
          Number(doc.size) !== size
        )
          continue;
        const attr = doc.attributes?.find((a) => a instanceof Api.DocumentAttributeFilename);
        if (attr?.fileName !== 'block.bin') continue;
        await this.client.editMessage(this.peer, {
          message: id,
          text: caption,
          parseMode: false,
          linkPreview: false,
        });
        const [check] = await this.client.getMessages(this.peer, { ids: [id] });
        if (check?.message !== caption || String(check.media?.document?.id) !== String(doc.id))
          throw Error('Не удалось подтвердить подпись документа.');
        updated++;
      }
    }
    return updated;
  }
  async get(id) {
    const [post] = await this.client.getMessages(this.peer, { ids: [id] });
    if (!post?.media?.document) throw Error('Фрагмент файла отсутствует в канале.');
    if (Number(post.media.document.size) > 32 * 1024 * 1024)
      throw Error('Размер фрагмента превышает 32 МБ.');
    return this.client.downloadMedia(post, {});
  }
  async getRange(id, offset, length, size) {
    // Only aligned integrity pages are requested. Telegram caps GetFile at 512 KiB.
    const step = 512 * 1024;
    if (
      !Number.isSafeInteger(size) ||
      size > 32 * 1024 * 1024 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % step ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      offset + length > size ||
      (length % step && offset + length !== size)
    )
      throw Error('Некорректный диапазон чтения.');
    const [post] = await this.client.getMessages(this.peer, { ids: [id] });
    if (post?.id !== id || Number(post?.media?.document?.size) !== size)
      throw Error('Фрагмент файла отсутствует или изменён.');
    const chunks = [];
    let received = 0;
    for await (const part of this.client.iterDownload({
      file: post.media,
      offset: helpers.returnBigInt(offset),
      requestSize: step,
      limit: Math.ceil(length / step),
    })) {
      if (!Buffer.isBuffer(part) || part.length !== Math.min(step, length - received))
        throw Error('Telegram вернул неверный размер фрагмента.');
      chunks.push(part);
      received += part.length;
    }
    if (received !== length) throw Error('Telegram вернул неполный фрагмент.');
    return Buffer.concat(chunks, length);
  }
  async latest() {
    const item = (list) => list.find((m) => m.message === snapshot && m.media?.document);
    const post =
      item(await this.client.getMessages(this.peer, { limit: 80 })) ||
      item(await this.client.getMessages(this.peer, { search: snapshot, limit: 8 }));
    if (!post) return null;
    if (Number(post.media.document.size) > 32 * 1024 * 1024)
      throw Error('Список файлов слишком велик.');
    const data = await this.client.downloadMedia(post, {});
    return JSON.parse(data.toString('utf8'));
  }
  async stop() {
    this.cancelled = true;
    this.router.stop();
    await this.client.destroy();
  }
}
module.exports = { Cloud };
