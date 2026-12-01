import { useEffect, useState } from "react";
import { useResolvedAvatarSrc } from "../features/profile/localAvatarCache";
import { isValidAvatarUrl } from "../utils/avatar";
import { getInitials } from "../utils/identity";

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
  const resolvedSrc = useResolvedAvatarSrc(avatarUrl);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [resolvedSrc]);

  const showImage = isValidAvatarUrl(resolvedSrc) && !failed;

  return (
    <div
      className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-full font-semibold text-white ${className}`}
      style={{ backgroundColor: showImage ? "#1b1f27" : avatarColor }}
    >
      {showImage ? (
        <img
          src={resolvedSrc}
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
