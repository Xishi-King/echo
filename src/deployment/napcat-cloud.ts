import { randomBytes } from 'node:crypto';

// Pure configuration generation; no account login, paid API, or filesystem mutation.
export function buildNapcatCloudConfiguration(source: Record<string, string | undefined>) {
  const qq = source.BOT_QQ?.trim();
  if (!qq || !/^\d{5,12}$/u.test(qq))
    throw new Error('需要有效的机器人 BOT_QQ，不能使用官方 AppID');
  const token = randomBytes(32).toString('hex');
  const webuiToken = randomBytes(32).toString('hex');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !key.startsWith('QQ_OFFICIAL_')) env[key] = value;
  }
  Object.assign(env, {
    QQ_TRANSPORT: 'onebot',
    BOT_QQ: qq,
    NODE_ENV: 'production',
    DEBUG_ENABLED: 'false',
    ONEBOT_WS_HOST: '0.0.0.0',
    ONEBOT_WS_PORT: '6100',
    ONEBOT_WS_PATH: '/onebot/v11/ws',
    ONEBOT_HTTP_BASE_URL: 'http://napcat:3000',
    ONEBOT_ACCESS_TOKEN: token,
    DATABASE_URL: 'file:/app/data/milestone.db',
    KNOWLEDGE_DIR: '/app/knowledge',
    TEMP_AUDIO_DIR: '/app/data/temp-audio',
    FFMPEG_PATH: '/usr/bin/ffmpeg',
    FFPROBE_PATH: '/usr/bin/ffprobe',
    ZOOM_CHAT_DIR: '/app/data/zoom',
    MILESTONE_LIBRARY_ENABLED: 'false',
    ADMIN_ENABLED: 'true',
    ADMIN_PUBLIC_NO_LOGIN: 'false',
    ADMIN_HOST: '0.0.0.0',
    ADMIN_PORT: '6101',
    ADMIN_USERNAME: source.ADMIN_USERNAME || 'admin',
    ADMIN_PASSWORD: source.ADMIN_PASSWORD || randomBytes(24).toString('hex'),
    NAPCAT_IMAGE: source.NAPCAT_IMAGE || 'mlikiowa/napcat-docker:latest',
    NAPCAT_WEBUI_TOKEN: webuiToken,
  });
  const onebot = {
    network: {
      httpServers: [
        {
          enable: true,
          name: 'Echo-cloud-http',
          host: '0.0.0.0',
          port: 3000,
          enableCors: false,
          enableWebsocket: false,
          messagePostFormat: 'array',
          token,
          debug: false,
        },
      ],
      httpClients: [],
      websocketServers: [],
      websocketClients: [
        {
          enable: true,
          name: 'Echo-cloud-reverse-ws',
          url: 'ws://echo:6100/onebot/v11/ws',
          reportSelfMessage: false,
          messagePostFormat: 'array',
          token,
          debug: false,
          heartInterval: 30000,
          reconnectInterval: 5000,
          verifyCertificate: true,
        },
      ],
    },
  };
  return { env, onebot, fileName: `onebot11_${qq}.json` };
}
