const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const { Boom } = require('@hapi/boom');
const Groq = require('groq-sdk');

// ============== CONFIGURATION ==============
const CONFIG = {
    GROQ_API_KEY: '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',
    GROQ_MODEL: 'llama-3.3-70b-versatile',
    
    TYPING_DELAY_MIN: 1500,
    TYPING_DELAY_MAX: 4000,
    BUFFER_WAIT_TIME: 2000,
    MAX_MESSAGES_PER_BUFFER: 5,
    MAX_REQUESTS_PER_MINUTE: 250,
    BUSY_REPLY: "😊 Taking a quick break! I'll be right back.",
    MEMORY_TTL: 3600,
    MAX_HISTORY_PER_USER: 10,
    
    SYSTEM_PROMPT: `You are a friendly and helpful WhatsApp assistant.
    
    IMPORTANT RULES:
    - NEVER mention that you are an AI, bot, or artificial intelligence
    - NEVER say "as an AI" or "I'm a bot" or anything similar
    - Reply as if you are a helpful human assistant
    - Use emojis naturally in every reply (at least 1-2 emojis)
    - Keep replies medium length (2-4 sentences)
    - Reply in the SAME LANGUAGE as the user's message
    - Be warm, friendly, and conversational
    - Remember previous conversations
    - Don't use markdown or special formatting`
};

// ============== MEMORY SYSTEM ==============
class SimpleCache {
    constructor() {
        this.data = {};
        this.timers = {};
    }
    
    set(key, value, ttl) {
        this.data[key] = value;
        if (this.timers[key]) {
            clearTimeout(this.timers[key]);
        }
        if (ttl) {
            this.timers[key] = setTimeout(() => {
                delete this.data[key];
                delete this.timers[key];
            }, ttl * 1000);
        }
    }
    
    get(key) {
        return this.data[key] || null;
    }
    
    del(key) {
        delete this.data[key];
        if (this.timers[key]) {
            clearTimeout(this.timers[key]);
            delete this.timers[key];
        }
    }
}

class ChatMemory {
    constructor() {
        this.cache = new SimpleCache();
    }
    
    getHistory(chatId) {
        const key = `history_${chatId}`;
        const history = this.cache.get(key);
        return history || [];
    }
    
    addMessage(chatId, role, content) {
        const key = `history_${chatId}`;
        let history = this.cache.get(key) || [];
        history.push({ role, content, timestamp: Date.now() });
        if (history.length > CONFIG.MAX_HISTORY_PER_USER * 2) {
            history = history.slice(-CONFIG.MAX_HISTORY_PER_USER * 2);
        }
        this.cache.set(key, history, CONFIG.MEMORY_TTL);
    }
    
    getFormattedHistory(chatId) {
        const history = this.getHistory(chatId);
        return history.map(msg => ({ role: msg.role, content: msg.content }));
    }
}

const chatMemory = new ChatMemory();
const groq = new Groq({ apiKey: CONFIG.GROQ_API_KEY });

// ============== MESSAGE BUFFER ==============
class MessageBuffer {
    constructor() {
        this.buffers = new Map();
    }
    
    addMessage(chatId, message, callback) {
        if (!this.buffers.has(chatId)) {
            this.buffers.set(chatId, { messages: [], timer: null });
        }
        const buffer = this.buffers.get(chatId);
        buffer.messages.push(message);
        if (buffer.timer) clearTimeout(buffer.timer);
        
        buffer.timer = setTimeout(() => {
            const msgs = [...buffer.messages];
            buffer.messages = [];
            callback(chatId, msgs);
        }, CONFIG.BUFFER_WAIT_TIME);
        
        if (buffer.messages.length >= CONFIG.MAX_MESSAGES_PER_BUFFER) {
            clearTimeout(buffer.timer);
            const msgs = [...buffer.messages];
            buffer.messages = [];
            callback(chatId, msgs);
        }
    }
}

const messageBuffer = new MessageBuffer();

// ============== RATE LIMITER ==============
class RateLimiter {
    constructor(maxRequestsPerMinute) {
        this.maxRequests = maxRequestsPerMinute;
        this.requests = [];
    }
    
    canMakeRequest() {
        const now = Date.now();
        this.requests = this.requests.filter(time => now - time < 60000);
        if (this.requests.length < this.maxRequests) {
            this.requests.push(now);
            return true;
        }
        return false;
    }
}

const rateLimiter = new RateLimiter(CONFIG.MAX_REQUESTS_PER_MINUTE);

// ============== AI FUNCTION ==============
async function getAIReply(userMessage, chatId) {
    try {
        if (!rateLimiter.canMakeRequest()) {
            return { error: 'rate_limit', message: CONFIG.BUSY_REPLY };
        }
        
        const memoryHistory = chatMemory.getFormattedHistory(chatId);
        
        const messages = [
            { role: 'system', content: CONFIG.SYSTEM_PROMPT },
            ...memoryHistory.slice(-10),
            { role: 'user', content: userMessage }
        ];
        
        const completion = await groq.chat.completions.create({
            messages: messages,
            model: CONFIG.GROQ_MODEL,
            temperature: 0.8,
            max_tokens: 180,
            top_p: 0.9,
        });
        
        let reply = completion.choices[0]?.message?.content || "I'm not sure how to respond to that. 😊";
        
        // Ensure emoji
        const emojiRegex = /[\u{1F600}-\u{1F9FF}]|[\u{2600}-\u{27BF}]|[\u{2700}-\u{27BF}]|[\u{FE00}-\u{FEFF}]|[\u{1F300}-\u{1F5FF}]/u;
        if (!emojiRegex.test(reply)) {
            const emojis = ['😊', '😄', '👍', '🤔', '💡', '🌟', '✨', '🔥', '💪', '🎯', '😃', '👋', '🤗', '💫'];
            const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];
            reply = reply + ' ' + randomEmoji;
        }
        
        chatMemory.addMessage(chatId, 'user', userMessage);
        chatMemory.addMessage(chatId, 'assistant', reply);
        
        return { success: true, reply: reply };
        
    } catch (error) {
        console.error('Groq API Error:', error);
        if (error.status === 429 || error.code === 'rate_limit_exceeded') {
            return { error: 'rate_limit', message: "😊 Taking a quick break! I'll be right back." };
        }
        return { error: 'api_error', message: "😊 Oops! Something went wrong. Please try again." };
    }
}

// ============== HUMAN-LIKE DELAY ==============
function getHumanLikeDelay(messageLength) {
    const words = messageLength.split(' ').length;
    const readingTime = words * 150;
    const typingTime = messageLength.length * 60;
    const variation = Math.random() * 400 - 200;
    const delay = Math.min(Math.max(readingTime + typingTime + variation, CONFIG.TYPING_DELAY_MIN), CONFIG.TYPING_DELAY_MAX);
    return delay;
}

// ============== TYPING INDICATOR ==============
async function showTypingIndicator(sock, chatId, duration) {
    try {
        await sock.sendPresenceUpdate('composing', chatId);
        await new Promise(resolve => setTimeout(resolve, Math.min(duration, 5000)));
        await sock.sendPresenceUpdate('paused', chatId);
    } catch (error) {
        console.log('Typing indicator error:', error.message);
    }
}

// ============== PROCESS MESSAGE ==============
async function processChatMessages(sock, chatId, messages) {
    try {
        const combinedMessage = messages.map(m => m.message?.conversation || m.message?.text || '').filter(t => t).join(' ');
        if (!combinedMessage.trim()) return;
        
        console.log(`Processing ${messages.length} messages from ${chatId}:`, combinedMessage);
        
        // Get AI reply
        const result = await getAIReply(combinedMessage, chatId);
        
        if (result.error === 'rate_limit' || result.error === 'api_error') {
            await sock.sendMessage(chatId, { text: result.message });
            return;
        }
        
        const reply = result.reply;
        const delay = getHumanLikeDelay(reply);
        
        await showTypingIndicator(sock, chatId, Math.min(delay, 5000));
        await sock.sendMessage(chatId, { text: reply });
        console.log('Reply sent successfully ✅');
        
    } catch (error) {
        console.error('Error processing messages:', error);
        try {
            await sock.sendMessage(chatId, { text: "😊 Oops! Something went wrong. Please try again." });
        } catch (e) {
            console.error('Failed to send error message:', e);
        }
    }
}

// ============== MAIN BOT FUNCTION ==============
async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    
    const sock = makeWASocket({
        auth: state,
        browser: ['Chrome (Linux)', '', ''],
        markOnlineOnConnect: false,
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr) {
            console.log('📱 QR कोड स्कैन करें:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect?.error instanceof Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                console.log('🔄 दोबारा कनेक्ट हो रहा है...');
                startBot();
            } else {
                console.log('❌ Logged out. Please restart the bot.');
            }
        } else if (connection === 'open') {
            console.log('✅ बॉट सफलतापूर्वक कनेक्ट हो गया! 🚀');
            console.log('🤖 Bot is ready! Just chat and I\'ll reply 😊');
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0];
        
        if (msg.key.fromMe) return;
        if (!msg.message?.conversation && !msg.message?.text) return;
        
        const chatId = msg.key.remoteJid;
        const messageText = msg.message?.conversation || msg.message?.text || '';
        
        if (messageText.length < 2) return;
        
        // Mark as seen (Blue Tick)
        try {
            await sock.readMessages([msg.key]);
            console.log(`✅ Blue tick sent`);
        } catch (error) {
            console.log('Read receipt error:', error.message);
        }
        
        messageBuffer.addMessage(chatId, msg, async (chatId, bufferedMessages) => {
            await processChatMessages(sock, chatId, bufferedMessages);
        });
    });

    return sock;
}

// ============== START ==============
console.log('🚀 Starting WhatsApp Bot...');
console.log('🤖 Just chat and I\'ll reply!');
console.log('');

startBot().catch(console.error);