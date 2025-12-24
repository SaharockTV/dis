let localStream, peers = {}, isMicMuted = false, isDeafened = false;
let audioContext, analyser, microphone, speakingInterval;

async function joinVoiceChannel(channelId) {
    try {
        if (localStream) leaveVoiceChannel();
        localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        setupAudioAnalysis(localStream);
        socket.emit('join_voice_channel', channelId);
    } catch (e) { alert("Microphone needed."); }
}

function leaveVoiceChannel() {
    if (localStream) localStream.getTracks().forEach(t => t.stop());
    Object.values(peers).forEach(p => p.close());
    peers = {};
    document.getElementById('audio-container').innerHTML = '';
    if (speakingInterval) clearInterval(speakingInterval);
}

function setupAudioAnalysis(stream) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
    analyser = audioContext.createAnalyser();
    microphone = audioContext.createMediaStreamSource(stream);
    microphone.connect(analyser);
    analyser.fftSize = 512;
    const dataArray = new Uint8Array(analyser.frequencyBinCount);

    speakingInterval = setInterval(() => {
        if (isMicMuted) return;
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for(let i=0; i<dataArray.length; i++) sum += dataArray[i];
        let avg = sum / dataArray.length;
        socket.emit('voice_speaking', avg > 20);
    }, 100);
}

function createPeer(id, caller, stream) {
    const peer = new RTCPeerConnection({iceServers:[{urls:'stun:stun.l.google.com:19302'}]});
    stream.getTracks().forEach(t => peer.addTrack(t, stream));
    peer.onicecandidate = e => e.candidate && socket.emit('sending_signal', {userToSignal:id, callerID:caller, signal:{type:'candidate', candidate:e.candidate}});
    peer.ontrack = e => {
        if(!document.getElementById(`audio-${id}`)) {
            const a = document.createElement('audio');
            a.id = `audio-${id}`; a.srcObject = e.streams[0]; a.autoplay=true; 
            document.getElementById('audio-container').appendChild(a);
        }
    };
    return peer;
}

socket.on('all_voice_users', users => users.forEach(id => {
    const p = createPeer(id, socket.id, localStream);
    peers[id] = p;
    p.createOffer().then(o => { p.setLocalDescription(o); socket.emit('sending_signal', {userToSignal:id, callerID:socket.id, signal:o}); });
}));

socket.on('user_joined_voice', p => {
    const peer = createPeer(p.callerID, socket.id, localStream);
    peers[p.callerID] = peer;
    if(p.signal.type === 'offer') {
        peer.setRemoteDescription(new RTCSessionDescription(p.signal));
        peer.createAnswer().then(a => { peer.setLocalDescription(a); socket.emit('returning_signal', {callerID:p.callerID, signal:a}); });
    } else peer.addIceCandidate(new RTCIceCandidate(p.signal.candidate));
});

socket.on('receiving_returned_signal', p => {
    if(peers[p.id]) {
        if(p.signal.type==='answer') peers[p.id].setRemoteDescription(new RTCSessionDescription(p.signal));
        else peers[p.id].addIceCandidate(new RTCIceCandidate(p.signal.candidate));
    }
});

socket.on('user_left_voice', id => { if(peers[id]) peers[id].close(); delete peers[id]; document.getElementById(`audio-${id}`)?.remove(); });

function toggleMic() {
    isMicMuted = !isMicMuted;
    localStream.getAudioTracks()[0].enabled = !isMicMuted;
    document.getElementById('btn-mic').style.color = isMicMuted ? '#ed4245' : '';
}

function toggleDeafen() {
    isDeafened = !isDeafened;
    document.querySelectorAll('audio').forEach(a => a.muted = isDeafened);
    document.getElementById('btn-deafen').style.color = isDeafened ? '#ed4245' : '';
}