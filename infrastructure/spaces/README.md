---
title: OpenAnnotate
emoji: 🏷️
colorFrom: green
colorTo: pink
sdk: docker
app_port: 8080
hf_oauth: true
hf_oauth_scopes:
  - email
suggested_hardware: cpu-basic
header: mini
license: apache-2.0
short_description: Label images, video, text, audio, documents and chats
---

# OpenAnnotate in a Space

Label images, video, text, audio, documents, chats and point clouds together, without a server of
your own. This folder is the whole Space: a `README.md` with its settings and a `Dockerfile`.

1. **Make the Space.** On [huggingface.co/new-space](https://huggingface.co/new-space) choose Docker
   and a blank template, then add these two files to it. Hugging Face asks for a paid plan to make a
   Space with Docker: PRO for your own account, Team or Enterprise for an organization. The hardware
   *CPU basic* is free after that, and enough to label with several people.
2. **Attach storage before you begin.** In the settings of the Space, add a private storage bucket
   and mount it at `/data` for reading and writing. Without one, everything is deleted when the
   Space restarts: after 48 hours without visitors, and whenever it is changed. The app says so on
   its first page until there is a bucket.
3. **Sign in with Hugging Face.** Whoever made the Space owns the installation. Other people get in
   when you invite them under Members, with the email address of their account at Hugging Face. To
   let everybody in who can open the Space, choose a role for new people in Settings, Sign-in.

A public Space shows strangers no more than the sign-in page. A private one can be opened only by
people who may see the Space.

## What is different here

- **In the page of the Space** the app is in a frame, where signing in with a password works.
  Signing in with Hugging Face opens a tab of its own, which has more room for the work too.
- **The database runs on the disk of the Space**, because a bucket cannot hold one that is in use.
  The bucket gets a copy every minute when something changed, and when the Space stops. A Space that
  crashes can lose the last minute. Files go into the bucket at once.
- **Keep the bucket private.** It holds your data, and the key that stored passwords are encrypted
  with.
- **No email is sent.** Spaces cannot reach mail servers. Copy the links of invitations instead.
- **Two copies must not share one bucket.** Each would overwrite the database of the other.

## With Python

Make a key in Settings, API keys. `your-name-space` is in the address that *Embed this Space* shows.

```python
from openannotate import Client

oa = Client("https://your-name-space.hf.space", "oa_...")
```

A private Space also wants a token of Hugging Face that may read it:
`Client(url, key, hf_token="hf_...")`.

## Your own version

`FROM ghcr.io/djuboor/open-annotate:latest` takes the newest release whenever the Space is built
again. Write a version in place of `latest` to stay with one.
