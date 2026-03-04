# S3 Stream

A minimal web app to stream videos (1–25 GB) from an Amazon S3 bucket directly to a Chromecast or Google TV. No backend server, no third-party storage costs.

---

## How It Works

1. You enter a **Cognito Identity Pool ID** and bucket name once — stored in your browser's `localStorage`. No secret keys required.
2. The app exchanges the Pool ID for short-lived temporary credentials (via AWS Cognito) and lists every video in the bucket. It generates a **pre-signed URL** for each video you open. No data passes through any server; the browser (or Chromecast) fetches the video straight from S3 using HTTP range requests.
3. Tap the cast button to send the pre-signed URL to the Chromecast. The TV streams directly from S3.

---

## Prerequisites

| What | Why |
|---|---|
| AWS account + S3 bucket containing your videos | Source of truth for all media |
| Cognito Identity Pool (unauthenticated) | Provides temporary, scoped credentials — no secret keys |
| Chromecast / Google TV on the same network | Casting target |
| Chrome browser (desktop or Android) | Required for Google Cast Web Sender SDK |

---

## AWS Setup

### 1. Create a Cognito Identity Pool

1. Open **Cognito → Identity pools → Create identity pool**.
2. Name it anything (e.g. `s3stream-pool`).
3. Under **Unauthenticated identities**, enable **"Enable access to unauthenticated identities"**.
4. Click **Create Pool**. AWS will create two IAM roles automatically.

### 2. Grant S3 Read Access to the Unauthenticated Role

After the pool is created, AWS shows the two generated roles. Click the **Unauth_Role** link:

1. **Add permissions → Create inline policy → JSON tab** → paste:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "S3StreamReadOnly",
      "Effect": "Allow",
      "Action": [
        "s3:ListBucket",
        "s3:GetObject"
      ],
      "Resource": [
        "arn:aws:s3:::YOUR-BUCKET-NAME",
        "arn:aws:s3:::YOUR-BUCKET-NAME/*"
      ]
    }
  ]
}
```

2. Replace `YOUR-BUCKET-NAME` and save the policy.

### 3. Extend the Role's Session Duration to 12 Hours

By default IAM roles allow only 1-hour sessions, which caps pre-signed URL validity to 1 hour regardless of what the app requests.

1. **IAM → Roles → search for `Unauth_Role`** (the one created by Cognito).
2. Click **Edit** (top-right) → **Maximum session duration** → choose **12 hours** → **Save**.

> Without this step pre-signed URLs expire after 1 hour even though 12 hours are requested.

### 4. Copy the Identity Pool ID

Back in **Cognito → Identity pools**, open your pool → **Edit identity pool**. Copy the **Identity pool ID** — it looks like:

```
us-east-1:xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

> **Note:** The Identity Pool ID is _not_ a secret. It's safe to paste into the app and share with trusted users of the same library.

---

### 2. Configure S3 CORS (Required)

The browser makes requests directly to S3, so the bucket must allow cross-origin requests. Without this, all video loads and pre-signed URL fetches will be blocked.

Open your bucket → **Permissions → Cross-origin resource sharing (CORS)** and paste:

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedOrigins": ["*"],
    "ExposeHeaders": [
      "Accept-Ranges",
      "Content-Range",
      "Content-Length",
      "Content-Type",
      "ETag"
    ],
    "MaxAgeSeconds": 3600
  }
]
```

> **Note:** `Accept-Ranges` and `Content-Range` are critical. Without them, the browser and Chromecast cannot seek inside large files.
>
> For production use, replace `"*"` in `AllowedOrigins` with your actual hosting URL (e.g. `"https://s3stream.yourdomain.com"`).

---

## Running the App

The app is a single static page — no build step needed.

### Option A — Local (recommended for home use)

```bash
# Python (comes pre-installed on macOS/Linux)
cd /path/to/s3stream
python3 -m http.server 8080

# then open:  http://localhost:8080
```

Or with Node:

```bash
npx serve .
# then open the URL it prints
```

> **Important:** The Google Cast SDK only activates on `localhost` or **HTTPS**. On a plain `file://` URL the cast button will not appear.

### Option B — Host on S3 as a Static Website

1. Create a second bucket (or use a subfolder) for the app files.
2. Upload `index.html`, `app.js`, `styles.css`.
3. Enable **Static website hosting** → note the endpoint URL.
4. Add that URL to the `AllowedOrigins` in the CORS policy above.
5. Open the S3 website URL in Chrome.

---

## First-Time Setup in the App

Fill in the setup form:

| Field | Example |
|---|---|
| Identity Pool ID | `us-east-1:xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` |
| Bucket Name | `my-videos-bucket` |
| Folder Prefix *(optional)* | `videos/` |

Click **Connect**. The app fetches temporary credentials from Cognito, validates bucket access, then loads your video library.

To change settings later, tap the **⚙** icon in the library header.

---

## Casting to Chromecast / Google TV

1. Make sure your Chromecast and your phone/computer are on the **same Wi-Fi network**.
2. Open a video — the **cast icon** (📺) appears in the header when a Chromecast is found.
3. Tap it, pick your device. The TV starts streaming directly from S3.
4. The phone shows a "Casting to TV" overlay. Use the Chromecast's native media controls (lock screen, Google Home app) to seek/pause.
5. Tap **Stop Casting** to return playback to the phone.

---

## Supported Formats

| Format | Local playback | Chromecast |
|---|---|---|
| MP4 (H.264 / H.265) | ✅ | ✅ |
| WebM (VP8 / VP9) | ✅ | ✅ |
| MOV | ✅ (macOS/iOS) | ⚠ Limited |
| MKV | Depends on browser | ✗ Not supported |
| AVI | Depends on browser | ✗ Not supported |

The app shows an inline warning on files with limited cast support. To transcode:

```bash
# Convert MKV/MOV/AVI → MP4 with ffmpeg:
ffmpeg -i input.mkv -c:v copy -c:a aac output.mp4
```

---

## Large File Notes (1–25 GB)

- Pre-signed URLs are valid for **12 hours** — enough for any single session.
- Seeking works because S3 honours HTTP `Range` requests natively (no re-download needed).
- Chromecast handles its own buffering; phone CPU/memory usage stays minimal.
- Multiple devices can stream different (or the same) files simultaneously — S3 is stateless and scales automatically.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Connection failed" on setup | Check region spelling, bucket name, and that the IAM policy is attached to the correct user |
| Videos load but can't seek | S3 CORS is missing `Accept-Ranges` / `Content-Range` in `ExposeHeaders` |
| Cast icon never appears | Must be on Chrome + HTTPS or localhost; Chromecast must be on the same network |
| Chromecast shows error after casting | Usually a non-MP4 format; transcode to MP4 H.264 |
| Credentials warning in browser console | Normal — AWS SDK v2 warns about deprecation; functionality is unaffected |

---

## Security Notes

- The **Identity Pool ID** is stored in browser localStorage. Unlike IAM secret keys, it is _not_ a sensitive credential — it cannot be used to write, delete, or administer anything. The actual power lives in the IAM role attached to the pool.
- Pre-signed URLs expire after 1 hour (matching Cognito's default temporary-credential lifetime) and are read-only.
- The IAM policy grants no upload or delete permissions.
- To restrict access further (e.g. limit which devices can use the pool), you can add a condition on the Cognito role's trust policy or restrict allowed origins in the S3 CORS policy.
