import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';

/**
 * Small plaintext IMAP and SMTP servers on loopback that take only access tokens. They refuse one
 * the way Google does, in two steps: first the reason in base64, then, after the client's answer,
 * the refusal. GreenMail refuses in one step.
 */

const SOH = String.fromCharCode(1);
const REASON = Buffer.from(
  '{"status":"400","schemes":"Bearer","scope":"https://mail.google.com/"}',
).toString('base64');

export interface SaslLogin {
  mechanism: string;
  /** The access token in the client's payload; undefined if it has none, as in a password login. */
  token: string | undefined;
  /** What the client answered to the reason of a refusal. */
  answer?: string;
}

export interface SaslServer {
  port: number;
  logins: SaslLogin[];
  /** Every message the SMTP server took. */
  messages: string[];
  /** The SMTP server refuses every message after it got it. */
  refuseMessages: boolean;
  /** Every line the clients sent, without the lines of messages. */
  lines: string[];
  /** Resolves when no connection is open any more. */
  idle: () => Promise<void>;
  close: () => Promise<void>;
}

type Reply = (text: string) => void;
type LineHandler = (line: string, reply: Reply, socket: Socket) => void;

/** The payload of testAccount's user with a token, as it goes over the wire. */
export function xoauth2(token: string, user = 'a@example.org'): string {
  return Buffer.from(`user=${user}${SOH}auth=Bearer ${token}${SOH}${SOH}`).toString('base64');
}

/** `text` and everything in it that decodes from base64, for a search that must find no token. */
export function withDecoded(text: string): string {
  const words = text.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? [];
  return [text, ...words.map((word) => Buffer.from(word, 'base64').toString('utf8'))].join('\n');
}

function tokenIn(payload: string): string | undefined {
  const fields = Buffer.from(payload, 'base64').toString('utf8').split(SOH);
  const prefix = 'auth=Bearer ';
  return fields.find((field) => field.startsWith(prefix))?.slice(prefix.length);
}

async function listen(
  greeting: string,
  handlerFor: (record: SaslServer) => LineHandler,
): Promise<SaslServer> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    const reply: Reply = (text) => {
      socket.write(`${text}\r\n`);
    };
    const handle = handlerFor(record);
    let buffered = '';
    socket.setEncoding('utf8').on('data', (chunk: string) => {
      buffered += chunk;
      const complete = buffered.split('\r\n');
      buffered = complete.pop() ?? '';
      for (const line of complete) handle(line, reply, socket);
    });
    reply(greeting);
  });
  const record: SaslServer = {
    port: 0,
    logins: [],
    messages: [],
    refuseMessages: false,
    lines: [],
    idle: async () => {
      await Promise.all([...sockets].map((socket) => once(socket, 'close')));
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP port');
  record.port = address.port;
  return record;
}

/** `capabilities` names the mechanisms, for example 'SASL-IR AUTH=XOAUTH2'. */
export function startImapServer(
  accepted: ReadonlySet<string>,
  capabilities: string,
): Promise<SaslServer> {
  const all = `IMAP4rev1 ${capabilities}`;
  return listen(`* OK [CAPABILITY ${all}] ready`, ({ logins, lines }) => {
    /** Takes the next line instead of the command parser. */
    let pending: ((line: string) => void) | undefined;
    return (line, reply, socket) => {
      lines.push(line);
      if (pending !== undefined) {
        const take = pending;
        pending = undefined;
        take(line);
        return;
      }
      const [tag = '', command = '', mechanism = '', payload] = line.split(' ');
      const authenticate = (sent: string): void => {
        const token = tokenIn(sent);
        const login: SaslLogin = { mechanism, token };
        logins.push(login);
        if (token !== undefined && accepted.has(token)) {
          reply(`${tag} OK [CAPABILITY ${all}] signed in`);
          return;
        }
        pending = (answer) => {
          login.answer = answer;
          reply(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)`);
        };
        reply(`+ ${REASON}`);
      };
      switch (command.toUpperCase()) {
        case 'AUTHENTICATE':
          if (payload !== undefined) authenticate(payload);
          else {
            pending = authenticate;
            reply('+ ');
          }
          break;
        case 'CAPABILITY':
          reply(`* CAPABILITY ${all}`);
          reply(`${tag} OK done`);
          break;
        case 'LOGOUT':
          reply('* BYE');
          reply(`${tag} OK done`);
          socket.end();
          break;
        default:
          reply(`${tag} OK done`);
      }
    };
  });
}

/**
 * `refusal` is the final reply to a token that is not in `accepted`, in one step or after a 334 with
 * the reason. An empty one closes the connection instead.
 */
export function startSmtpServer(
  accepted: ReadonlySet<string>,
  refusal = '535 5.7.8 Username and Password not accepted',
  steps: 1 | 2 = 2,
): Promise<SaslServer> {
  return listen('220 ready', (record) => {
    const { logins, lines, messages } = record;
    let login: SaslLogin | undefined;
    let message: string[] | undefined;
    return (line, reply, socket) => {
      if (message !== undefined) {
        if (line === '.') {
          messages.push(message.join('\r\n'));
          message = undefined;
          reply(record.refuseMessages ? '554 5.7.1 refused' : '250 accepted');
        } else message.push(line);
        return;
      }
      lines.push(line);
      if (login !== undefined) {
        login.answer = line;
        login = undefined;
        if (refusal === '') socket.destroy();
        else reply(refusal);
        return;
      }
      const [command = '', mechanism = '', payload = ''] = line.split(' ');
      switch (command.toUpperCase()) {
        case 'EHLO':
          reply('250-localhost');
          reply('250 AUTH PLAIN LOGIN XOAUTH2');
          break;
        case 'AUTH': {
          const token = tokenIn(payload);
          const attempt: SaslLogin = { mechanism, token };
          logins.push(attempt);
          if (token !== undefined && accepted.has(token)) reply('235 accepted');
          else if (steps === 1) reply(refusal);
          else {
            login = attempt;
            reply(`334 ${REASON}`);
          }
          break;
        }
        case 'DATA':
          message = [];
          reply('354 go on');
          break;
        case 'QUIT':
          reply('221 bye');
          socket.end();
          break;
        default:
          reply('250 ok');
      }
    };
  });
}
