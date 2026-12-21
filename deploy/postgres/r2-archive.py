"""Small scoped R2 client for Ubuntu hosts without the awscli package."""
import os
import re
import shutil
import sys
from contextlib import closing

BUCKET = "ayin-production-db-backups"
ARCHIVE = re.compile(r"postgresql/daily/\d{4}/\d{2}/\d{2}/ayin-postgresql-\d{8}T\d{6}Z-[0-9a-f]{12}\.dump\.age(?:\.manifest\.json|\.sha256)?")


def require_new_object(request, **kwargs):
    # Ubuntu 24.04's botocore predates the IfNoneMatch argument on PutObject.
    request.headers["If-None-Match"] = "*"


def transfer(client, operation, bucket, key, path):
    if bucket != BUCKET or not ARCHIVE.fullmatch(key):
        raise ValueError("unexpected backup location")
    if operation == "put":
        client.meta.events.register("before-sign.s3.PutObject", require_new_object)
        with open(path, "rb") as payload:
            client.put_object(Bucket=bucket, Key=key, Body=payload,
                              ContentType="application/octet-stream", CacheControl="no-store")
    elif operation == "get":
        with open(path, "xb") as dest:
            with closing(client.get_object(Bucket=bucket, Key=key)["Body"]) as body:
                shutil.copyfileobj(body, dest, length=1024 * 1024)
    else:
        raise ValueError("unsupported backup operation")


def main():
    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError
    os.umask(0o077)
    account, operation, bucket, key, path = sys.argv[1:]
    if not re.fullmatch(r"[a-f0-9]{32}", account):
        raise ValueError("invalid R2 account")
    try:
        client = boto3.client("s3", region_name="auto",
                              endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
                              config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))
        transfer(client, operation, bucket, key, path)
    except ClientError as exc:
        sys.exit("R2 transfer failed with HTTP " + str(exc.response["ResponseMetadata"]["HTTPStatusCode"]))
    except Exception as exc:
        sys.exit("R2 transfer failed: " + type(exc).__name__)


if __name__ == "__main__":
    main()
