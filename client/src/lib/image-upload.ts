import { getAuthHeaders, parseErrorMessage } from "@/lib/queryClient";

export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export type HostedImage = { name: string; url: string; size: number; uploadedAt: string };
export type UploadProgressCallback = (percent: number) => void;

export function formatImageSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function absoluteImageUrl(url: string) {
  return /^https?:\/\//i.test(url) ? url : `${window.location.origin}${url}`;
}

export async function uploadImageFile(file: File, onProgress?: UploadProgressCallback): Promise<HostedImage> {
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
    throw new Error("Choose a PNG, JPEG, WebP, or GIF image");
  }
  return new Promise<HostedImage>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/admin/images/upload");
    const headers = getAuthHeaders();
    Object.entries(headers).forEach(([key, value]) => {
      if (typeof value === "string") request.setRequestHeader(key, value);
    });
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.upload.onprogress = event => {
      if (event.lengthComputable) onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
    };
    request.onerror = () => reject(new Error("Network error while uploading image"));
    request.onload = () => {
      const text = request.responseText || "";
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(parseErrorMessage(text, "Image upload failed")));
        return;
      }
      try { resolve(JSON.parse(text) as HostedImage); } catch { reject(new Error("Image upload returned an invalid response")); }
    };
    onProgress?.(0);
    request.send(file);
  });
}
