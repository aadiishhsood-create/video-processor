const express = require('express');
const ytdl = require('@distube/ytdl-core');
const ffmpeg = require('fluent-ffmpeg');
const { YoutubeTranscript } = require('youtube-transcript');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

const app = express();
app.use(express.json({ limit: '50mb' }));

// Install ffmpeg on Render.com startup
async function installFFmpeg() {
  try {
    console.log('📦 Checking FFmpeg installation...');
    await execPromise('ffmpeg -version');
    console.log('✅ FFmpeg already installed');
  } catch (error) {
    console.log('⚙️ Installing FFmpeg...');
    try {
      await execPromise('apt-get update && apt-get install -y ffmpeg');
      console.log('✅ FFmpeg installed successfully');
    } catch (installError) {
      console.error('❌ FFmpeg installation failed:', installError.message);
    }
  }
}

// Create temp directory
const tmpDir = path.join(__dirname, 'tmp');
if (!fs.existsSync(tmpDir)) {
  fs.mkdirSync(tmpDir, { recursive: true });
}

// Health check
app.get('/', (req, res) => {
  res.json({ 
    status: 'ok', 
    service: 'Video Processor API',
    timestamp: new Date().toISOString(),
    endpoints: {
      health: 'GET /',
      processVideo: 'POST /process-video',
      createClip: 'POST /create-clip',
      generateSRT: 'POST /generate-srt',
      cleanup: 'POST /cleanup'
    }
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 1. Download video + get transcript
app.post('/process-video', async (req, res) => {
  const { videoId } = req.body;
  
  if (!videoId) {
    return res.status(400).json({ error: 'videoId required' });
  }

  console.log(`📥 Processing video: ${videoId}`);

  try {
    const videoPath = path.join(tmpDir, `video_${videoId}.mp4`);
    const url = `https://www.youtube.com/watch?v=${videoId}`;

    // Download video
    console.log('⬇️ Downloading video...');
    await new Promise((resolve, reject) => {
      const stream = ytdl(url, { 
        quality: 'highest',
        filter: 'videoandaudio'
      });
      
      stream.pipe(fs.createWriteStream(videoPath));
      stream.on('end', resolve);
      stream.on('error', reject);
    });

    console.log('✅ Video downloaded');

    // Get transcript with timestamps
    console.log('📝 Fetching transcript...');
    let transcript = [];
    let transcriptText = '';
    
    try {
      const rawTranscript = await YoutubeTranscript.fetchTranscript(videoId);
      
      transcript = rawTranscript.map(item => ({
        start: item.offset / 1000, // Convert to seconds
        duration: item.duration / 1000,
        text: item.text
      }));

      transcriptText = transcript.map(t => 
        `${t.start.toFixed(2)}s: ${t.text}`
      ).join('\n');

      console.log('✅ Transcript fetched');
    } catch (transcriptError) {
      console.warn('⚠️ Transcript not available:', transcriptError.message);
      transcriptText = 'Transcript not available for this video';
    }

    res.json({
      success: true,
      videoPath: videoPath.replace(__dirname, ''),
      videoId,
      transcript,
      transcriptText,
      message: 'Video processed successfully'
    });

  } catch (error) {
    console.error('❌ Error:', error.message);
    res.status(500).json({ 
      error: error.message,
      videoId
    });
  }
});

// 2. Create clip from timestamps
app.post('/create-clip', async (req, res) => {
  const { videoId, startTime, endTime } = req.body;

  if (!videoId || startTime === undefined || endTime === undefined) {
    return res.status(400).json({ 
      error: 'videoId, startTime, and endTime required' 
    });
  }

  console.log(`✂️ Creating clip: ${videoId} (${startTime}s - ${endTime}s)`);

  try {
    const inputPath = path.join(tmpDir, `video_${videoId}.mp4`);
    const clipPath = path.join(tmpDir, `clip_${videoId}.mp4`);
    const reelPath = path.join(tmpDir, `reel_${videoId}.mp4`);

    if (!fs.existsSync(inputPath)) {
      return res.status(404).json({ 
        error: 'Video file not found. Please call /process-video first.' 
      });
    }

    // Convert MM:SS or MM:SS.mmm to seconds
    const parseTime = (time) => {
      if (typeof time === 'number') return time;
      const parts = time.split(':');
      if (parts.length === 2) {
        return parseFloat(parts[0]) * 60 + parseFloat(parts[1]);
      }
      return parseFloat(time);
    };

    const start = parseTime(startTime);
    const end = parseTime(endTime);
    const duration = end - start;

    // Step 1: Extract clip
    console.log('⏱️ Extracting clip...');
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .setStartTime(start)
        .setDuration(duration)
        .output(clipPath)
        .videoCodec('libx264')
        .audioCodec('aac')
        .on('end', () => {
          console.log('✅ Clip extracted');
          resolve();
        })
        .on('error', reject)
        .run();
    });

    // Step 2: Convert to 9:16 for Instagram Reels
    console.log('📱 Converting to 9:16 format...');
    await new Promise((resolve, reject) => {
      ffmpeg(clipPath)
        .videoFilters([
          'scale=1080:-2',
          'pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black',
          'setsar=1'
        ])
        .output(reelPath)
        .videoCodec('libx264')
        .audioCodec('aac')
        .outputOptions([
          '-preset fast',
          '-crf 23'
        ])
        .on('end', () => {
          console.log('✅ Reel created');
          resolve();
        })
        .on('error', reject)
        .run();
    });

    // Get file size
    const stats = fs.statSync(reelPath);
    const fileSizeMB = (stats.size / (1024 * 1024)).toFixed(2);

    // Cleanup intermediate clip
    if (fs.existsSync(clipPath)) {
      fs.unlinkSync(clipPath);
    }

    res.json({
      success: true,
      videoId,
      reelPath: reelPath.replace(__dirname, ''),
      size: stats.size,
      sizeMB: fileSizeMB,
      downloadUrl: `/download/${videoId}`,
      message: 'Clip created successfully'
    });

  } catch (error) {
    console.error('❌ Error:', error.message);
    res.status(500).json({ 
      error: error.message,
      videoId
    });
  }
});

// 3. Generate SRT captions
app.post('/generate-srt', async (req, res) => {
  const { transcript, startOffset = 0 } = req.body;

  if (!transcript || !Array.isArray(transcript)) {
    return res.status(400).json({ error: 'transcript array required' });
  }

  console.log('📝 Generating SRT captions...');

  try {
    let srtContent = '';
    let index = 1;

    transcript.forEach(item => {
      const adjustedStart = Math.max(0, item.start - startOffset);
      const adjustedEnd = adjustedStart + item.duration;

      srtContent += `${index}\n`;
      srtContent += `${formatSRTTime(adjustedStart)} --> ${formatSRTTime(adjustedEnd)}\n`;
      srtContent += `${item.text}\n\n`;
      index++;
    });

    console.log('✅ SRT generated');

    res.json({
      success: true,
      srt: srtContent,
      entries: transcript.length
    });

  } catch (error) {
    console.error('❌ Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Helper: Convert seconds to SRT time format
function formatSRTTime(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const millis = Math.floor((seconds % 1) * 1000);

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

// Download endpoint
app.get('/download/:videoId', (req, res) => {
  const { videoId } = req.params;
  const filePath = path.join(tmpDir, `reel_${videoId}.mp4`);

  if (fs.existsSync(filePath)) {
    res.download(filePath, `reel_${videoId}.mp4`);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

// Cleanup old files
app.post('/cleanup', (req, res) => {
  const maxAge = 3600000; // 1 hour
  const now = Date.now();
  let deleted = 0;

  try {
    fs.readdirSync(tmpDir).forEach(file => {
      if (file.startsWith('video_') || file.startsWith('clip_') || file.startsWith('reel_')) {
        const filePath = path.join(tmpDir, file);
        const stats = fs.statSync(filePath);
        
        if (now - stats.mtimeMs > maxAge) {
          fs.unlinkSync(filePath);
          deleted++;
        }
      }
    });

    console.log(`🧹 Cleaned up ${deleted} files`);
    res.json({ deleted, message: `Cleaned up ${deleted} old files` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Auto-cleanup every hour
setInterval(() => {
  console.log('🧹 Running automatic cleanup...');
  fetch(`http://localhost:${PORT}/cleanup`, { method: 'POST' })
    .catch(err => console.error('Cleanup error:', err));
}, 3600000);

const PORT = process.env.PORT || 10000;

// Initialize
(async () => {
  await installFFmpeg();
  app.listen(PORT, () => {
    console.log(`🎬 Video Processing Service`);
    console.log(`📡 Running on port ${PORT}`);
    console.log(`✅ Ready to process videos!`);
  });
})();