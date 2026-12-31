import { expect, test } from "vitest";
import { folderOf, placeIn, s3Policy, serviceAccountIn } from "./access";

test("the policy allows one folder and nothing beside it", () => {
  expect(folderOf("/train//night")).toBe("train/night/");
  const [list, read] = JSON.parse(s3Policy("photos", "train")).Statement;
  expect(list.Condition).toEqual({ StringLike: { "s3:prefix": "train/*" } });
  expect(read.Resource).toBe("arn:aws:s3:::photos/train/*");
  const [listAll, readAll] = JSON.parse(s3Policy("photos", "")).Statement;
  expect(listAll.Condition).toBeUndefined();
  expect(readAll.Resource).toBe("arn:aws:s3:::photos/*");
});

test("the service account is read from its key file", () => {
  expect(serviceAccountIn('{"client_email": "a@b.iam.gserviceaccount.com"}')).toBe(
    "a@b.iam.gserviceaccount.com",
  );
  expect(serviceAccountIn("half a fi")).toBeNull();
  expect(serviceAccountIn("null")).toBeNull();
});

test("a pasted address is taken apart into bucket and folder", () => {
  expect(placeIn(" s3://photos/train/night/ ")).toEqual({
    bucket: "photos",
    prefix: "train/night",
  });
  expect(placeIn("gs://photos")).toEqual({ bucket: "photos" });
  expect(placeIn("photos")).toEqual({ bucket: "photos" });
});
