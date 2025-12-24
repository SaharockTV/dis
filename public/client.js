const socket = io();
let currentUser = { username: null, permissions: [] };
let currentChannel = "general";
let contextTarget = null;
let oldestMessageId = null;
let isLoadingMessages = false;

// --- AUTH & INIT ---
window.onload = () => {
    const accessToken = localStorage.getItem('sahari_access');
    const refreshToken = localStorage.getItem('sahari_refresh');
    
    if (accessToken) {
        socket.emit('login', { token: accessToken });
    } else if (refreshToken) {
        refreshSession(refreshToken);
    } else {
        document.getElementById('login-modal').style.display = 'flex';
    }

    const observer = new IntersectionObserver(entries => {
        if(entries[0].isIntersecting && !isLoadingMessages && oldestMessageId) loadMoreMessages();
    }, { threshold: 1.0 });
    observer.observe(document.getElementById('scroll-sentinel-top'));
};

function refreshSession(token) {
    fetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
    }).then(res => res.ok ? res.json() : null)
      .then(data => {
          if(data && data.accessToken) {
              localStorage.setItem('sahari_access', data.accessToken);
              socket.emit('login', { token: data.accessToken });
          } else {
              localStorage.clear();
              document.getElementById('login-modal').style.display = 'flex';
          }
      });
}

let selectedAvatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
function selectAvatar(img) {
    document.querySelectorAll('.avatar-option').forEach(el => el.classList.remove('selected'));
    img.classList.add('selected');
    selectedAvatar = img.src;
}

function login() {
    const username = document.getElementById('login-username').value;
    if (username) socket.emit('login', { username, avatar: selectedAvatar });
}

socket.on('auth_failed', () => {
    const refresh = localStorage.getItem('sahari_refresh');
    if(refresh) refreshSession(refresh);
    else document.getElementById('login-modal').style.display = 'flex';
});

socket.on('login_error', msg => document.getElementById('auth-error').innerText = msg);

socket.on('login_success', (data) => {
    currentUser = data;
    localStorage.setItem('sahari_access', data.accessToken);
    localStorage.setItem('sahari_refresh', data.refreshToken);
    document.getElementById('login-modal').style.display = 'none';
    document.getElementById('my-username').innerText = data.username;
    document.getElementById('my-avatar').style.backgroundImage = `url('${data.avatar}')`;
    
    updateServerUI(data.serverSettings);
    if(data.permissions.includes('view_audit_log')) {
        document.getElementById('admin-cog').style.display = 'inline-block';
    }
    
    currentChannel = data.serverSettings.defaultChannel || 'general';
    switchTextChannel(currentChannel);
});

// --- SERVER SETTINGS ---
function openServerSettings() {
    if(!currentUser.permissions.includes('manage_server')) return alert("Access Denied");
    document.getElementById('settings-modal').style.display = 'flex';
    // Populate current values
    document.getElementById('settings-name').value = document.getElementById('server-name-display').innerText;
}

function saveServerSettings() {
    const name = document.getElementById('settings-name').value;
    const channel = document.getElementById('settings-channel').value;
    const file = document.getElementById('settings-icon').files[0];
    
    if (file) {
        // Resize on client
        const reader = new FileReader();
        reader.onload = e => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                canvas.width = 128; canvas.height = 128;
                canvas.getContext('2d').drawImage(img, 0, 0, 128, 128);
                const base64 = canvas.toDataURL('image/png');
                socket.emit('update_server_settings', { name, icon: base64, defaultChannel: channel });
                closeSettings();
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    } else {
        socket.emit('update_server_settings', { name, defaultChannel: channel });
        closeSettings();
    }
}

function closeSettings() {
    document.getElementById('settings-modal').style.display = 'none';
}

socket.on('server_settings_updated', (settings) => {
    updateServerUI(settings);
});

function updateServerUI(settings) {
    if(!settings) return;
    document.getElementById('server-name-display').innerText = settings.name;
    if(settings.icon) {
        const icon = document.getElementById('server-icon-main');
        icon.style.backgroundImage = `url('${settings.icon}')`;
        icon.innerHTML = '';
    }
}

// --- AUDIT LOGS ---
function openAuditLog() {
    document.getElementById('audit-modal').style.display = 'flex';
    fetch('/api/audit-logs').then(r=>r.json()).then(logs => {
        const list = document.getElementById('audit-list');
        list.innerHTML = logs.map(l => `
            <div class="audit-item">
                <span style="color:#72767d">${l.timestamp}</span> 
                <span class="audit-action">${l.action}</span> by <b>${l.user}</b>: ${l.details}
            </div>`).join('');
    });
}

socket.on('audit_log_update', log => {
    if(document.getElementById('audit-modal').style.display === 'flex') {
        const list = document.getElementById('audit-list');
        list.innerHTML = `
            <div class="audit-item">
                <span style="color:#72767d">${log.timestamp}</span> 
                <span class="audit-action">${log.action}</span> by <b>${log.user}</b>: ${log.details}
            </div>` + list.innerHTML;
    }
});

// --- CHAT & SKELETONS ---
function loadMoreMessages() {
    isLoadingMessages = true;
    // Show Skeletons
    const container = document.getElementById('messages-container');
    const sentinel = document.getElementById('scroll-sentinel-top');
    const tmpl = document.getElementById('skeleton-msg');
    
    // Inject 3 skeletons
    const skeletons = [];
    for(let i=0; i<3; i++) {
        const clone = tmpl.content.cloneNode(true);
        const el = clone.querySelector('.skeleton-wrapper');
        skeletons.push(el);
        container.insertBefore(clone, sentinel.nextSibling);
    }

    fetch(`/api/messages?channel=${currentChannel}${oldestMessageId ? '&beforeId='+oldestMessageId : ''}`)
        .then(res => res.json())
        .then(msgs => {
            // Remove skeletons
            skeletons.forEach(s => s.remove());
            
            if(msgs.length === 0) return;
            const oldHeight = container.scrollHeight;
            msgs.reverse().forEach(msg => {
                container.insertBefore(createMessageElement(msg), sentinel.nextSibling);
                oldestMessageId = msg.id;
            });
            container.scrollTop = container.scrollHeight - oldHeight;
            isLoadingMessages = false;
        });
}

const msgInput = document.getElementById('message-input');
msgInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter' && msgInput.value.trim()) {
        // Simple command check on client or send to server
        const text = msgInput.value.trim();
        if (text === '/clear') {
            document.getElementById('messages-container').innerHTML = '<div id="scroll-sentinel-top"></div>';
            oldestMessageId = null;
        } else {
            socket.emit('send_message', { channelId: currentChannel, text });
        }
        msgInput.value = '';
    }
});

function createMessageElement(data) {
    const div = document.createElement('div');
    div.classList.add('message');
    let content = data.text;
    if (data.image) content += `<br><img src="${data.image}" class="chat-image" onclick="window.open(this.src)">`;
    div.innerHTML = `
        <div class="message-avatar" style="background-image: url('${data.avatar}')"></div>
        <div class="message-content">
            <div class="message-header">
                <span class="message-username" style="color: ${data.roleColor}">${data.username}</span>
                <span class="message-timestamp">${data.timestamp}</span>
            </div>
            <div class="message-text">${content}</div>
        </div>`;
    return div;
}

socket.on('receive_message', msg => {
    const c = document.getElementById('messages-container');
    c.appendChild(createMessageElement(msg));
    c.scrollTop = c.scrollHeight;
});

socket.on('system_message', data => {
    const div = document.createElement('div');
    div.style.padding = "5px 16px"; div.style.color = "#aaa";
    div.innerHTML = `<i>${data.text}</i>`;
    document.getElementById('messages-container').appendChild(div);
    document.getElementById('messages-container').scrollTop = 99999;
});

socket.on('system_error', msg => alert(msg));

// --- MEMBERS LIST ---
socket.on('update_member_list', (members) => {
    const list = document.getElementById('members-list');
    list.innerHTML = '';
    let lastRole = null;
    members.forEach(m => {
        if (m.role !== lastRole) {
            list.innerHTML += `<div class="category">${m.role.toUpperCase()}</div>`;
            lastRole = m.role;
        }
        list.innerHTML += `
            <div class="member" oncontextmenu="showContext(event, '${m.id}')">
                <div class="avatar-small ${m.isSpeaking?'avatar-speaking':''}" style="background-image: url('${m.avatar}')">
                    <div class="status-circle"></div>
                </div>
                <div class="username" style="color:${m.roleColor}">${m.username}</div>
            </div>`;
    });
});

function showContext(e, id) {
    e.preventDefault();
    if (id === currentUser.id) return;
    contextTarget = id;
    const menu = document.getElementById('context-menu');
    menu.style.display = 'block';
    menu.style.left = e.pageX + 'px'; menu.style.top = e.pageY + 'px';
}
document.addEventListener('click', () => document.getElementById('context-menu').style.display = 'none');

function adminAction(action) { socket.emit('admin_action', { action, targetId: contextTarget }); }

function switchTextChannel(ch) {
    currentChannel = ch;
    document.getElementById('current-channel-name').innerText = ch;
    const container = document.getElementById('messages-container');
    container.innerHTML = '<div id="scroll-sentinel-top"></div>';
    oldestMessageId = null;
    loadMoreMessages();
    document.querySelectorAll('.channel').forEach(c => c.classList.remove('active-channel'));
    // Logic to highlight correct channel element omitted for brevity
}

function joinVoice(ch) { joinVoiceChannel(ch); }