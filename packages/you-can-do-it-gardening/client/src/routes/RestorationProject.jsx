import React, { useContext, useEffect, useState } from 'react'

import "../assets/style/restorationProject.css"
import { Text } from '@nextui-org/react';
import { WLBlockHeader, WLLayoutText } from '../libraries/Web-Legos/components/Text';
import { WLSpinnerPage } from '../libraries/Web-Legos/components/Layout';
import { AddModelButton, ModelEditButton, ModelEditModal } from '../libraries/Web-Legos/components/Modals';
import { SiteModel } from '../libraries/Web-Legos/api/models.ts';
import { AuthenticationManager } from '../libraries/Web-Legos/api/auth.ts';
import { AnalyticsManager } from '../libraries/Web-Legos/api/analytics.ts';
import { cmsAssetUrl } from '../libraries/Web-Legos/api/cms.ts';

import { blockHeaderFill } from "../assets/style/colors";
import { RestorationProjectItem } from '../api/siteModels.ts';
import { CurrentSignInContext } from '../App';

/**
 * The Park Restoration page (/restoration-project): an editable introduction, then entries with a photo,
 * a title and text (each optional), in order. Editing uses the permissions Jess already has: site text for the introduction and
 * gallery pictures for the entries.
 */
export default function RestorationProject() {

  const {currentSignIn} = useContext(CurrentSignInContext);
  const {authenticationManager} = useContext(AuthenticationManager.Context);
  const {analyticsManager} = useContext(AnalyticsManager.Context);

  useEffect(() => {
    analyticsManager.logPageView("restoration-project");
  }, [analyticsManager]);

  const [userCanEditText, setUserCanEditText] = useState(false);
  const [userCanEditItems, setUserCanEditItems] = useState(false);

  useEffect(() => {
    authenticationManager.getPermission(currentSignIn, "siteText").then(p => setUserCanEditText(p));
    authenticationManager.getPermission(currentSignIn, "gallery-pictures").then(p => setUserCanEditItems(p));
  }, [authenticationManager, currentSignIn]);

  const [items, setItems] = useState([]);
  const [itemsFetched, setItemsFetched] = useState(false);
  const [currentModel, setCurrentModel] = useState(new SiteModel());
  const [editModalOpen, setEditModalOpen] = useState(false);

  useEffect(() => {
    RestorationProjectItem.getAndSet(setItems, setItemsFetched);
  }, [])

  return (
    <WLSpinnerPage dependencies={[itemsFetched]}>
      <ModelEditModal open={editModalOpen} setOpen={setEditModalOpen} model={currentModel} />
      <WLBlockHeader text="Park Restoration" color={blockHeaderFill} short />
      <section className="restoration-project">
        <WLLayoutText firestoreId="restoration-project-intro" align="center" editable={userCanEditText}>
          {userCanEditText ? "Click here to add an introduction." : ""}
        </WLLayoutText>
        {items.map((item) => (
          <article className="restoration-project-item" key={item.id}>
            {item.imageSource && <img className="img-shadow" src={cmsAssetUrl(item.imageSource)} alt={item.title || "Park restoration"} />}
            <div className="restoration-project-item-text">
              {item.title && <Text h2 size="$2xl">{item.title}</Text>}
              {item.description && <Text css={{whiteSpace: "pre-line"}}>{item.description}</Text>}
              <ModelEditButton model={RestorationProjectItem} data={item} userCanEdit={userCanEditItems} setCurrentModel={setCurrentModel} setEditModalOpen={setEditModalOpen} />
            </div>
          </article>
        ))}
        <AddModelButton userCanEdit={userCanEditItems} model={RestorationProjectItem} setCurrentModel={setCurrentModel} setEditModalOpen={setEditModalOpen} />
      </section>
    </WLSpinnerPage>
  )
}
