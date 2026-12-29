import React from "react";
import { Upload } from "antd";

import { Dropzone } from "./Dropzone";

type UploadDraggerProps = React.ComponentProps<typeof Upload.Dragger> & {
	/** Without it only the children are shown, unlike disabled which shows that the target is offline */
	canUpload: boolean;
};

/** Lets files be dropped anywhere on the children */
export default function UploadDragger({ canUpload, ...props }: UploadDraggerProps) {
	if (!canUpload) {
		return <>{props.children}</>;
	}
	return <Upload.Dragger className="save-list-dragger" openFileDialogOnClick={false} {...props}>
		<Dropzone disabled={props.disabled} />
		{props.children}
	</Upload.Dragger>;
}
