const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const https = require("https");
const http = require("http");
const Video = require("../models/Video");

class VideoQueue {
  constructor() {
    this.currentJobId = null;
    this.childProcess = null;
    this.io = null;
    this.logsBuffer = "";
    this.pendingQueue = [];
  }

  isBusy() {
    return this.currentJobId !== null;
  }

  getCurrentJobId() {
    return this.currentJobId;
  }

  setIo(io) {
    this.io = io;
  }

  async startJob(videoDoc, io) {
    if (this.isBusy()) {
      console.log(`[VideoQueue] Worker is busy. Enqueuing job '${videoDoc.title}' (${videoDoc._id})...`);
      this.pendingQueue.push({ videoDoc, io });
      videoDoc.status = "Pending";
      videoDoc.logs = (videoDoc.logs || "") + "\n[SYSTEM] Enqueued job in queue. Will start automatically after current video finishes.";
      await videoDoc.save();
      this.broadcastUpdate(videoDoc);
      return { queued: true, position: this.pendingQueue.length };
    }

    if (io) this.setIo(io);

    const jobId = videoDoc._id.toString();
    this.currentJobId = jobId;
    const isResume = videoDoc.logs && videoDoc.logs.includes("[SYSTEM] Resuming pipeline");
    if (isResume) {
      this.logsBuffer = videoDoc.logs;
    } else {
      this.logsBuffer = `[SYSTEM] Starting job: ${videoDoc.title}\n[SYSTEM] Subject: ${videoDoc.subject}\n[SYSTEM] Language: ${videoDoc.language}\n`;
      videoDoc.progress = 0;
    }

    // Update database status
    videoDoc.status = "Pending";
    videoDoc.logs = this.logsBuffer;
    await videoDoc.save();
    this.broadcastUpdate(videoDoc);

    const pythonScript = path.join(__dirname, "..", "..", "python-service", "main.py");
    const pythonCwd = path.join(__dirname, "..", "..", "python-service");

    let pythonBin = process.platform === "win32" ? "python" : "python3";
    const venvBinLinux = path.join(pythonCwd, "venv", "bin", "python3");
    const venvBinWin = path.join(pythonCwd, "venv", "Scripts", "python.exe");

    if (fs.existsSync(venvBinLinux)) {
      pythonBin = venvBinLinux;
    } else if (fs.existsSync(venvBinWin)) {
      pythonBin = venvBinWin;
    } else if (process.env.PYTHON_PATH) {
      const pPath = process.env.PYTHON_PATH.trim();
      if (!(process.platform !== "win32" && /^[a-zA-Z]:/.test(pPath))) {
        pythonBin = pPath;
      }
    }

    const args = [
      "-u",
      pythonScript,
      "--job-id", jobId,
      "--subject", videoDoc.subject,
      "--language", videoDoc.language,
      "--use-music", videoDoc.useMusic !== undefined ? String(videoDoc.useMusic) : "true",
      "--use-subtitles", videoDoc.useSubtitles !== undefined ? String(videoDoc.useSubtitles) : "true",
      "--custom-prompt", videoDoc.customPrompt || "",
      "--video-type", videoDoc.videoType || "tech_news"
    ];

    if (videoDoc.videoType === "specific_content" && videoDoc.customScript) {
      args.push("--custom-script", videoDoc.customScript);
    }

    if (videoDoc.generateShorts) {
      args.push("--generate-shorts", "true");
    }

    // Always pass 10 facts for full video generation
    args.push("--facts-count", String(videoDoc.factsCount || 10));

    console.log(`Spawning Python process: ${pythonBin} ${args.join(" ")} in ${pythonCwd}`);
    this.childProcess = spawn(pythonBin, args, {
      cwd: pythonCwd,
      env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONWARNINGS: "ignore", PYTHONIOENCODING: "utf-8" }
    });

    this.childProcess.stdout.on("data", (data) => {
      this.handleProcessOutput(data.toString(), videoDoc);
    });

    this.childProcess.stderr.on("data", (data) => {
      this.handleProcessOutput(data.toString(), videoDoc, true);
    });

    this.childProcess.on("close", async (code, signal) => {
      console.log(`Python process exited with code ${code}, signal: ${signal}`);
      
      const latestDoc = await Video.findById(jobId);
      if (!latestDoc) {
        this.clearState();
        return;
      }

      if (latestDoc.status === "Stopped") {
        latestDoc.progress = 0;
        this.logsBuffer += `\n[SYSTEM] Job was stopped by user.`;
        latestDoc.logs = this.logsBuffer;
        await latestDoc.save();
        this.broadcastUpdate(latestDoc);
      } else if (code === 0 && latestDoc.status === "Completed") {
        latestDoc.progress = 100;
        latestDoc.videoPath = `/videos/${jobId}.mp4`;
        latestDoc.thumbnail = `/thumbnails/${jobId}.png`;
        this.logsBuffer += `\n[SYSTEM] Full video and 3 Shorts generated successfully! Saved locally.`;
        latestDoc.logs = this.logsBuffer;
        await latestDoc.save();
        this.broadcastUpdate(latestDoc);

        // 1. Immediately upload completed full video to YouTube via webhook uploader
        //    (Both automated Telugu/English and manual videos post upon completion unless disabled or already posted).
        //    Shorts remain scheduled for 9:00 AM, 2:00 PM, and 6:00 PM (1 Telugu + 1 English per slot).
        if (!latestDoc.disableAutoUpload && !latestDoc.isPosted) {
          await this.autoUploadToYouTube(latestDoc);
        } else if (latestDoc.disableAutoUpload) {
          this.logsBuffer += `\n[SYSTEM] Video saved locally (YouTube auto-upload disabled).`;
          latestDoc.logs = this.logsBuffer;
          await latestDoc.save();
          this.broadcastUpdate(latestDoc);
        }

        // 2. Chaining: If this was automated Telugu video, trigger English generation next
        await this.checkAndTriggerNextJob(latestDoc);
      } else {
        latestDoc.status = "Failed";
        latestDoc.progress = 0;
        if (code === null) {
          const sigMsg = signal ? `Signal ${signal}` : "Signal SIGKILL / Out of Memory";
          this.logsBuffer += `\n[SYSTEM] Process was terminated by the OS (${sigMsg}). Click 'Retry Pipeline' to resume from checkpoint.`;
        } else {
          this.logsBuffer += `\n[SYSTEM] Process exited with error code: ${code}`;
        }
        latestDoc.logs = this.logsBuffer;
        await latestDoc.save();
        this.broadcastUpdate(latestDoc);

        // Even if Telugu fails, still chain to daily English generation (or next queued job)
        await this.checkAndTriggerNextJob(latestDoc);
      }

      this.clearState();
    });
  }

  async autoUploadToYouTube(videoDoc) {
    if (videoDoc.disableAutoUpload) {
      console.log(`[VideoQueue] Auto-upload disabled for video '${videoDoc.title}'.`);
      return;
    }
    if (videoDoc.isPosted || videoDoc.youtubeVideoId || videoDoc.youtubeUrl) {
      console.log(`[VideoQueue] Video '${videoDoc.title}' (${videoDoc._id}) is ALREADY posted. Skipping auto-upload.`);
      return;
    }
    const webhookUrl = process.env.N8N_WEBHOOK_URL;
    if (!webhookUrl) {
      console.log(`[VideoQueue] N8N_WEBHOOK_URL not configured. Video saved locally.`);
      this.logsBuffer += `\n[SYSTEM] Notice: Video ready locally. Configure N8N_WEBHOOK_URL in .env to enable instant YouTube publishing.`;
      videoDoc.logs = this.logsBuffer;
      await videoDoc.save();
      this.broadcastUpdate(videoDoc);
      return;
    }

    // Atomic DB lock so concurrent triggers can never double-post the same video
    const lockedDoc = await Video.findOneAndUpdate(
      {
        _id: videoDoc._id,
        disableAutoUpload: { $ne: true },
        isPosted: { $ne: true },
        isUploading: { $ne: true },
        $or: [{ youtubeVideoId: "" }, { youtubeVideoId: null }, { youtubeVideoId: { $exists: false } }]
      },
      { $set: { isUploading: true, uploadStartedAt: new Date() } },
      { new: true }
    );
    if (!lockedDoc) {
      console.log(`[VideoQueue] Video '${videoDoc.title}' (${videoDoc._id}) is already posted, uploading, or disabled. Skipping.`);
      return;
    }

    console.log(`[VideoQueue] 🚀 Video generated! Automatically uploading '${videoDoc.title}' to YouTube...`);
    this.logsBuffer += `\n[SYSTEM] Video generation completed. Automatically uploading full video to YouTube...`;
    videoDoc.isUploading = true;
    videoDoc.uploadStartedAt = lockedDoc.uploadStartedAt;
    videoDoc.logs = this.logsBuffer;
    await videoDoc.save();
    this.broadcastUpdate(videoDoc);

    const { dispatchFullVideoToWebhook } = require("./webhookDispatcher");
    try {
      const dispatchResult = await dispatchFullVideoToWebhook(videoDoc);
      videoDoc.isUploading = false;
      if (dispatchResult.dispatched || dispatchResult.timeout) {
        let ytId = "";
        if (dispatchResult.response) {
          const respObj = Array.isArray(dispatchResult.response) ? dispatchResult.response[0] : dispatchResult.response;
          ytId = respObj?.youtubeVideoId || respObj?.uploadId || respObj?.id || "";
        }
        // Mark permanently posted to prevent multiple uploads
        videoDoc.isPosted = true;
        videoDoc.postedAt = videoDoc.postedAt || new Date();
        if (ytId) {
          videoDoc.youtubeVideoId = ytId;
          videoDoc.youtubeUrl = `https://www.youtube.com/watch?v=${ytId}`;
        }
        this.logsBuffer += `\n[SYSTEM] Full video successfully dispatched to YouTube for publishing!`;
      } else {
        const reason = dispatchResult.error || dispatchResult.reason || "Dispatch failed";
        this.logsBuffer += `\n[SYSTEM] Notice: YouTube auto-upload notification: ${reason}`;
      }
      videoDoc.logs = this.logsBuffer;
      await videoDoc.save();
      this.broadcastUpdate(videoDoc);
    } catch (err) {
      console.error("[VideoQueue] Error during auto upload:", err);
      videoDoc.isUploading = false;
      this.logsBuffer += `\n[SYSTEM] YouTube auto-upload error: ${err.message}`;
      videoDoc.logs = this.logsBuffer;
      await videoDoc.save();
      this.broadcastUpdate(videoDoc);
    }
  }

  async checkAndTriggerNextJob(latestDoc) {
    // Only the morning automated Telugu Top-10 news chains into the English Top-10 news
    if (latestDoc.isAutomated && latestDoc.language === "telugu" && latestDoc.videoType === "telugu_news") {
      try {
        const { triggerDailyEnglishGeneration, getTodayStartInTimezone } = require("./scheduler");
        const todayStart = getTodayStartInTimezone ? getTodayStartInTimezone() : new Date(new Date().setHours(0, 0, 0, 0));
        const existingEnglishToday = await Video.findOne({
          isAutomated: true,
          videoType: "trending_news",
          createdAt: { $gte: todayStart }
        });
        if (!existingEnglishToday) {
          console.log(`[VideoQueue] 🎯 Telugu job finished (${latestDoc.status}). Triggering daily English news generation next...`);
          this.logsBuffer += `\n[SYSTEM] Triggering daily English video + 3 shorts generation pipeline...`;
          latestDoc.logs = this.logsBuffer;
          await latestDoc.save();
          this.broadcastUpdate(latestDoc);

          setTimeout(async () => {
            await triggerDailyEnglishGeneration(this.io);
          }, 3000);
          return;
        } else {
          console.log(`[VideoQueue] ℹ️ Daily automated English video already exists for today (${existingEnglishToday._id}). Skipping duplicate trigger.`);
        }
      } catch (err) {
        console.error("[VideoQueue] Error triggering English news generation:", err);
      }
    }

    this.processNextInQueue();
  }

  processNextInQueue() {
    if (this.pendingQueue && this.pendingQueue.length > 0) {
      const nextJob = this.pendingQueue.shift();
      console.log(`[VideoQueue] Starting next queued job (${nextJob.videoDoc._id})...`);
      setTimeout(() => {
        this.startJob(nextJob.videoDoc, nextJob.io || this.io).catch(err => {
          console.error("[VideoQueue] Error starting next queued job:", err);
        });
      }, 2000);
    }
  }

  async handleProcessOutput(data, videoDoc, isStderr = false) {
    const lines = data.split(/\r?\n/);
    let docChanged = false;

    for (let line of lines) {
      if (!line) continue;

      if (isStderr) {
        if (line.includes("FutureWarning") || line.includes("UserWarning") || line.includes("DeprecationWarning") || line.includes("warnings.warn")) {
          continue;
        }
        console.error(`[Python stderr] ${line}`);
        this.logsBuffer += `[PYTHON STDERR] ${line}\n`;
        docChanged = true;
        continue;
      }

      console.log(`[Python stdout] ${line}`);

      if (line.startsWith("@STATUS:")) {
        const newStatus = line.replace("@STATUS:", "").trim();
        videoDoc.status = newStatus;
        docChanged = true;
      } else if (line.startsWith("@PROGRESS:")) {
        const newProgress = parseInt(line.replace("@PROGRESS:", "").trim(), 10);
        if (!isNaN(newProgress)) {
          videoDoc.progress = newProgress;
          docChanged = true;
        }
      } else if (line.startsWith("@SCRIPT:")) {
        const scriptLog = line.replace("@SCRIPT:", "").trim();
        const scriptText = scriptLog.replace(/\\n/g, "\n");
        videoDoc.script = scriptText;
        docChanged = true;
      } else if (line.startsWith("@DURATION:")) {
        const duration = parseFloat(line.replace("@DURATION:", "").trim());
        if (!isNaN(duration)) {
          videoDoc.duration = Math.round(duration);
          docChanged = true;
        }
      } else if (line.startsWith("@FACTS:")) {
        try {
          const rawFacts = line.replace("@FACTS:", "").trim();
          videoDoc.facts = JSON.parse(rawFacts);
          docChanged = true;
        } catch (e) {
          console.error("Failed to parse @FACTS JSON:", e);
        }
      } else if (line.startsWith("@METADATA:")) {
        try {
          const rawMeta = line.replace("@METADATA:", "").trim();
          videoDoc.youtubeMetadata = JSON.parse(rawMeta);
          docChanged = true;
        } catch (e) {
          console.error("Failed to parse @METADATA JSON:", e);
        }
      } else if (line.startsWith("@SHORTS:")) {
        try {
          const rawShorts = line.replace("@SHORTS:", "").trim();
          videoDoc.shorts = JSON.parse(rawShorts);
          docChanged = true;
        } catch (e) {
          console.error("Failed to parse @SHORTS JSON:", e);
        }
      } else if (line.startsWith("@ERROR:")) {
        const errorMsg = line.replace("@ERROR:", "").trim();
        this.logsBuffer += `[PYTHON ERROR] ${errorMsg}\n`;
        docChanged = true;
      } else if (line.startsWith("[LOG]")) {
        const cleanLog = line.replace("[LOG]", "").trim();
        this.logsBuffer += `${cleanLog}\n`;
        docChanged = true;
      } else {
        this.logsBuffer += `${line}\n`;
        docChanged = true;
      }
    }

    if (docChanged) {
      videoDoc.logs = this.logsBuffer;
      await Video.updateOne(
        { _id: videoDoc._id },
        {
          status: videoDoc.status,
          progress: videoDoc.progress,
          script: videoDoc.script,
          duration: videoDoc.duration,
          logs: videoDoc.logs,
          facts: videoDoc.facts,
          youtubeMetadata: videoDoc.youtubeMetadata,
          shorts: videoDoc.shorts
        }
      );
      this.broadcastUpdate(videoDoc);
    }
  }

  broadcastUpdate(videoDoc) {
    if (this.io) {
      this.io.emit("job_update", {
        id: videoDoc._id,
        title: videoDoc.title,
        status: videoDoc.status,
        progress: videoDoc.progress,
        script: videoDoc.script,
        duration: videoDoc.duration,
        logs: videoDoc.logs,
        facts: videoDoc.facts,
        youtubeMetadata: videoDoc.youtubeMetadata,
        shorts: videoDoc.shorts
      });
    }
  }

  async stopJob(jobId) {
    if (this.currentJobId === jobId && this.childProcess) {
      console.log(`Stopping job ${jobId}...`);
      
      const videoDoc = await Video.findById(jobId);
      if (videoDoc) {
        videoDoc.status = "Stopped";
        await videoDoc.save();
      }

      this.childProcess.kill("SIGTERM");
      this.clearState();
      return true;
    }
    return false;
  }

  clearState() {
    this.currentJobId = null;
    this.childProcess = null;
  }

  /**
   * Fires an instant POST to the n8n webhook URL when a video completes.
   * N8N_WEBHOOK_URL is read from .env dynamically so you can change it without restart.
   * Example .env value:
   *   N8N_WEBHOOK_URL=https://your-n8n.com/webhook/bytewire-video-ready
   */
  notifyN8nWebhook(videoDoc) {
    const webhookUrl = process.env.N8N_WEBHOOK_URL;
    if (!webhookUrl) {
      // No webhook configured — silent skip
      return;
    }

    const payload = JSON.stringify({
      event: "video.completed",
      videoId: videoDoc._id.toString(),
      title: videoDoc.title,
      subject: videoDoc.subject,
      status: videoDoc.status,
      hasShorts: !!(videoDoc.shorts && videoDoc.shorts.length > 0),
      shortsCount: videoDoc.shorts ? videoDoc.shorts.length : 0,
      hasMetadata: !!(videoDoc.youtubeMetadata && videoDoc.youtubeMetadata.title),
      videoUrl: `${process.env.APP_URL || "https://ytvideo.harikothapalli.space"}/videos/${videoDoc._id}.mp4`,
      thumbnailUrl: `${process.env.APP_URL || "https://ytvideo.harikothapalli.space"}/thumbnails/${videoDoc._id}.png`,
      timestamp: new Date().toISOString()
    });

    try {
      const parsedUrl = new URL(webhookUrl);
      const transport = parsedUrl.protocol === "https:" ? https : http;

      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "User-Agent": "ByteWire-AI/1.0"
        },
        timeout: 10000
      };

      const req = transport.request(options, (res) => {
        console.log(`[n8n Webhook] Notified n8n of completed video '${videoDoc.title}' → HTTP ${res.statusCode}`);
      });

      req.on("error", (err) => {
        console.warn(`[n8n Webhook] Notification failed (non-critical): ${err.message}`);
      });

      req.on("timeout", () => {
        console.warn("[n8n Webhook] Request timed out after 10s (non-critical).");
        req.destroy();
      });

      req.write(payload);
      req.end();
    } catch (err) {
      console.warn(`[n8n Webhook] Invalid webhook URL or request error: ${err.message}`);
    }
  }
}

module.exports = new VideoQueue();
