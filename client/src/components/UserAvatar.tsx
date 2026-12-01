import { useEffect, useState } from "react";
import { getInitials } from "../utils/identity";
import { isValidAvatarUrl } from "../utils/avatar";

interface UserAvatarProps {
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  className?: string;
}

export function UserAvatar({
  nickname,
  avatarColor,
  avatarUrl,
  className = "h-8 w-8 text-xs",
}: UserAvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);

  const showImage = isValidAvatarUrl(avatarUrl) && !failed;

  return (
    <div
      className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-full font-semibold text-white ${className}`}
      style={{ backgroundColor: showImage ? "#1b1f27" : avatarColor }}
    >
      {showImage ? (
        <img
          src={avatarUrl}
          alt={nickname}
          loading="eager"
          decoding="auto"
          draggable={false}
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        getInitials(nickname)
      )}
    </div>
  );
}
